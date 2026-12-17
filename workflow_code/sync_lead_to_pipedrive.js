// HubSpot lead-based workflow → custom code action.
// Sends a HubSpot Lead to Pipedrive as a Lead, linked to a Pipedrive Organization
// (from the lead's Customer company) and a Person (from the lead's contact).
//
// Secrets: HUBSPOTTOKEN, PIPEDRIVETOKEN
// Leads whose associated company isn't Type = Customer are skipped.
const axios = require('axios');

const CUSTOMER_TYPE = 'Customer'; // stored value of company "type"
const ASSOC_LEAD_TO_PRIMARY_CONTACT = 578;
const ASSOC_LEAD_TO_PRIMARY_COMPANY = 610;

// ID properties that link HubSpot records to Pipedrive records.
const COMPANY_ORG_PROP = 'pipedrive_org_id';
const CONTACT_PERSON_PROP = 'pipedrive_person_id';
const LEAD_PD_PROP = 'pipedrive_lead_id'; // create this single-line text property on Leads

const clean = v => (v == null ? '' : String(v).trim());
const errDetail = e => JSON.stringify(e.response?.data || e.message);

// Retry on rate limits (429) and transient 5xx errors.
function withRetry(api) {
  api.interceptors.response.use(null, async error => {
    const cfg = error.config;
    const status = error.response?.status;
    const retryable = status === 429 || (status >= 500 && status < 600);
    if (!cfg || !retryable || (cfg.__retries || 0) >= 3) throw error;
    cfg.__retries = (cfg.__retries || 0) + 1;
    const retryAfter = Number(error.response.headers?.['retry-after']);
    const delayMs = retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** cfg.__retries;
    await new Promise(r => setTimeout(r, delayMs));
    return api(cfg);
  });
  return api;
}

const hubspotClient = token => withRetry(axios.create({
  baseURL: 'https://api.hubapi.com',
  headers: { Authorization: `Bearer ${token}` },
  timeout: 10000
}));

const pipedriveClient = token => withRetry(axios.create({
  baseURL: 'https://api.pipedrive.com',
  headers: { 'x-api-token': token },
  timeout: 10000
}));

// Associated IDs of one type, the ones carrying primaryTypeId (or a "Primary" label) first.
async function loadAssocIds(hs, fromType, fromId, toType, primaryTypeId) {
  const results = [];
  let after;
  do {
    const r = await hs.get(`/crm/v4/objects/${fromType}/${fromId}/associations/${toType}`, {
      params: { limit: 500, after }
    });
    results.push(...(r.data.results || []));
    after = r.data.paging?.next?.after;
  } while (after);
  const isPrimary = a => (a.associationTypes || []).some(t =>
    t.typeId === primaryTypeId || t.label === 'Primary');
  return [...results.filter(isPrimary), ...results.filter(a => !isPrimary(a))]
    .map(a => String(a.toObjectId))
    .filter((id, i, all) => all.indexOf(id) === i);
}

async function batchRead(hs, objectType, ids, properties) {
  if (!ids.length) return [];
  const r = await hs.post(`/crm/v3/objects/${objectType}/batch/read`, {
    properties, inputs: ids.map(id => ({ id }))
  });
  // Batch read doesn't keep input order; restore it so the primary record stays first.
  const byId = new Map((r.data.results || []).map(o => [String(o.id), o]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

// True if the Pipedrive record exists and isn't deleted.
async function pdExists(pd, path) {
  try {
    const r = await pd.get(path);
    return Boolean(r.data?.data) && !r.data.data.is_deleted;
  } catch (e) {
    if (e.response?.status === 404 || e.response?.status === 410) return false;
    throw e;
  }
}

// First exact match from a Pipedrive v2 search, or null.
async function pdSearch(pd, entity, field, term) {
  if (!term) return null;
  const r = await pd.get(`/api/v2/${entity}/search`, {
    params: { term, fields: field, exact_match: true, limit: 1 }
  });
  return r.data?.data?.items?.[0]?.item?.id ?? null;
}

// Find or create the Organization for the company: stored ID, then exact name match, then create.
// ownerId is applied only when creating; existing Organizations keep their owner. Returns { id, how }.
async function ensureOrganization(pd, company, ownerId) {
  const name = clean(company.properties?.name);
  const storedId = clean(company.properties?.[COMPANY_ORG_PROP]);

  if (storedId && await pdExists(pd, `/api/v2/organizations/${storedId}`)) {
    return { id: Number(storedId), how: 'linked' };
  }
  if (storedId) console.log(`Stored ${COMPANY_ORG_PROP} ${storedId} not found in Pipedrive; matching by name`);

  if (!name) throw new Error(`Company ${company.id} has no name; can't match or create an Organization`);

  const found = await pdSearch(pd, 'organizations', 'name', name);
  if (found) return { id: found, how: 'matched' };

  const r = await pd.post('/api/v2/organizations', { name, ...(ownerId && { owner_id: ownerId }) });
  console.log(`Created Pipedrive Organization "${name}" (${r.data.data.id})`);
  return { id: r.data.data.id, how: 'created' };
}

// Find or create the Person for the contact: stored ID, then exact email match, then create.
// ownerId is applied only when creating. Returns { id, how } or null if there's no contact.
async function ensurePerson(pd, contact, orgId, ownerId) {
  if (!contact) return null;
  const p = contact.properties || {};
  const email = clean(p.email);
  const storedId = clean(p[CONTACT_PERSON_PROP]);

  if (storedId && await pdExists(pd, `/api/v2/persons/${storedId}`)) {
    return { id: Number(storedId), how: 'linked' };
  }

  const found = await pdSearch(pd, 'persons', 'email', email);
  if (found) return { id: found, how: 'matched' };

  const name = [clean(p.firstname), clean(p.lastname)].filter(Boolean).join(' ') || email;
  if (!name) {
    console.log(`Contact ${contact.id} has no name or email; lead will have no Person`);
    return null;
  }

  const body = { name, org_id: orgId };
  if (ownerId) body.owner_id = ownerId;
  if (email) body.emails = [{ value: email, primary: true, label: 'work' }];
  if (clean(p.phone)) body.phones = [{ value: clean(p.phone), primary: true, label: 'work' }];
  const r = await pd.post('/api/v2/persons', body);
  console.log(`Created Pipedrive Person "${name}" (${r.data.data.id})`);
  return { id: r.data.data.id, how: 'created' };
}

// Pipedrive user ID for the company's HubSpot owner, matched by email. Returns
// { id, email } — id is null when there's no owner or no active Pipedrive user with that email,
// so the lead falls back to the API token's user.
async function resolveOwner(hs, pd, company) {
  const ownerId = clean(company.properties?.hubspot_owner_id);
  if (!ownerId) {
    console.log(`Company ${company.id} has no owner; lead owner defaults to the API token user`);
    return { id: null, email: '' };
  }

  let email = '';
  try {
    const r = await hs.get(`/crm/v3/owners/${ownerId}`, { params: { archived: false } });
    email = clean(r.data.email).toLowerCase();
  } catch (e) {
    console.error(`HubSpot owner ${ownerId} lookup failed:`, errDetail(e));
  }
  if (!email) return { id: null, email: '' };

  try {
    const r = await pd.get('/v1/users/find', { params: { term: email, search_by_email: 1 } });
    const user = (r.data?.data || []).find(u => clean(u.email).toLowerCase() === email && u.active_flag);
    if (user) return { id: user.id, email };
  } catch (e) {
    console.error(`Pipedrive user lookup failed for ${email}:`, errDetail(e));
  }
  console.log(`No active Pipedrive user for ${email}; lead owner defaults to the API token user`);
  return { id: null, email };
}

// Save a Pipedrive ID on the HubSpot record if it isn't already that value. Failures are logged,
// not thrown: the Pipedrive side is already done by this point.
async function writeBackId(hs, objectType, record, prop, value) {
  if (!record || value == null || clean(record.properties?.[prop]) === String(value)) return;
  try {
    await hs.patch(`/crm/v3/objects/${objectType}/${record.id}`, { properties: { [prop]: String(value) } });
  } catch (e) {
    console.error(`Couldn't save ${prop} on ${objectType} ${record.id}:`, errDetail(e));
  }
}

const EMPTY_OUTPUT = {
  result: '',           // created | already_synced | skipped_no_company | skipped_not_customer
  pipedrive_lead_id: '',
  pipedrive_org_id: '',
  org_action: '',       // linked | matched | created
  pipedrive_person_id: '',
  person_action: '',    // linked | matched | created | none
  company_type: '',
  owner_email: '',      // HubSpot company owner's email
  pipedrive_owner_id: '' // blank = no matching Pipedrive user; token user owns the lead
};

exports.main = async (event, callback) => {
  // Newer HubSpot runtimes use the return value; older ones pass a callback.
  const finish = outputFields => {
    const result = { outputFields: { ...EMPTY_OUTPUT, ...outputFields } };
    if (typeof callback === 'function') callback(result);
    return result;
  };

  try {
    const hsToken = process.env.HUBSPOTTOKEN;
    const pdToken = process.env.PIPEDRIVETOKEN;
    if (!hsToken) throw new Error('HUBSPOTTOKEN secret missing or not selected in action');
    if (!pdToken) throw new Error('PIPEDRIVETOKEN secret missing or not selected in action');

    const hs = hubspotClient(hsToken);
    const pd = pipedriveClient(pdToken);
    const leadId = String(event.object.objectId);

    const leadRes = await hs.get(`/crm/v3/objects/leads/${leadId}`, {
      params: { properties: ['hs_lead_name', LEAD_PD_PROP].join(',') }
    });
    const lead = leadRes.data;
    const existingPdLead = clean(lead.properties?.[LEAD_PD_PROP]);
    if (existingPdLead) {
      console.log(`Lead ${leadId} already synced to Pipedrive lead ${existingPdLead}`);
      return finish({ result: 'already_synced', pipedrive_lead_id: existingPdLead });
    }

    // Company: must be associated and Type = Customer. If there are several, use the primary
    // one when it's a Customer, otherwise the first Customer.
    const companyIds = await loadAssocIds(hs, 'leads', leadId, 'companies', ASSOC_LEAD_TO_PRIMARY_COMPANY);
    if (!companyIds.length) {
      console.log(`Lead ${leadId} has no associated company; skipped`);
      return finish({ result: 'skipped_no_company' });
    }
    const companies = await batchRead(hs, 'companies', companyIds, ['name', 'type', 'hubspot_owner_id', COMPANY_ORG_PROP]);
    const company = companies.find(c => clean(c.properties?.type).toLowerCase() === CUSTOMER_TYPE.toLowerCase());
    if (!company) {
      const types = companies.map(c => clean(c.properties?.type) || '(blank)').join('; ');
      console.log(`Lead ${leadId}: no associated company is Type = ${CUSTOMER_TYPE} (found: ${types}); skipped`);
      return finish({ result: 'skipped_not_customer', company_type: types });
    }

    const contactIds = await loadAssocIds(hs, 'leads', leadId, 'contacts', ASSOC_LEAD_TO_PRIMARY_CONTACT);
    const [contact] = await batchRead(hs, 'contacts', contactIds.slice(0, 1),
      ['firstname', 'lastname', 'email', 'phone', CONTACT_PERSON_PROP]);

    const owner = await resolveOwner(hs, pd, company);
    const org = await ensureOrganization(pd, company, owner.id);
    const person = await ensurePerson(pd, contact, org.id, owner.id);

    const companyName = clean(company.properties?.name);
    const title = clean(lead.properties?.hs_lead_name) || `${companyName} - HubSpot lead`;
    const leadBody = { title, organization_id: org.id };
    if (person) leadBody.person_id = person.id;
    if (owner.id) leadBody.owner_id = owner.id;

    const r = await pd.post('/v1/leads', leadBody);
    const pdLeadId = r.data.data.id;
    console.log(`Created Pipedrive lead "${title}" (${pdLeadId}) for ${companyName}`);

    // The lead write-back is what stops a re-enrolled lead from syncing twice, so it must succeed.
    await hs.patch(`/crm/v3/objects/leads/${leadId}`, { properties: { [LEAD_PD_PROP]: pdLeadId } });
    await writeBackId(hs, 'companies', company, COMPANY_ORG_PROP, org.id);
    await writeBackId(hs, 'contacts', contact, CONTACT_PERSON_PROP, person?.id);

    return finish({
      result: 'created',
      pipedrive_lead_id: pdLeadId,
      pipedrive_org_id: String(org.id),
      org_action: org.how,
      pipedrive_person_id: person ? String(person.id) : '',
      person_action: person ? person.how : 'none',
      company_type: clean(company.properties?.type),
      owner_email: owner.email,
      pipedrive_owner_id: owner.id ? String(owner.id) : ''
    });
  } catch (e) {
    console.error('Fatal:', errDetail(e));
    throw e;
  }
};
