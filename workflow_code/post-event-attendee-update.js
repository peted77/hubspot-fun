const axios = require('axios');

const MATCH_PROPERTY = 'marketing_lead_source'; // on Marketing Event AND Lead objects
const ASSOC_LEAD_TO_CONTACT = 578; // Lead → Contact (primary)
const ASSOC_LEAD_TO_COMPANY = 610; // Lead → Company
const ASSOC_CONTACT_TO_PRIMARY_COMPANY = 1;
const MARKETING_EVENT_TYPE = '0-54'; // Marketing Event objectTypeId
const REG_PROP = 'events_registered'; // contact multi-select of registered lead sources

// Skip events_attended values whose leading year ("2025-Event-...") is before this year:
// older events have no marketing event to match. Values without a leading year are kept.
// Raise this each January once the previous year's attendance uploads are done.
const MIN_SOURCE_YEAR = 2026;

// Contacts in these segments (list ID: name) are never marked attended, registered, or given
// Leads by this script; event_registration_audit.js cleans up anything they already have.
// Keep this the same as BLOCK_SEGMENTS in event_registration_audit.js.
const BLOCK_SEGMENTS = {
  187: '[Block]: Vendors (Use)',
  72: '[Block]: Alchemy Emails'
};
const SOURCE_YEAR_REGEX = /^(\d{4})-/;
const isOldSource = v => {
  const year = v.match(SOURCE_YEAR_REGEX)?.[1];
  return Boolean(year) && Number(year) < MIN_SOURCE_YEAR;
};

const clean = v => (v == null ? '' : String(v).trim());

// Split a multi-value field. HubSpot uses ";", but some integrations wrote ", " between
// values, so also split on a comma followed by a year ("..., 2025-Event-...").
const splitValues = v => clean(v).split(/;|,\s*(?=\d{4}-)/).map(clean).filter(Boolean);

const errDetail = e => JSON.stringify(e.response?.data || e.message);

// Retry on HubSpot rate limits (429) and transient 5xx errors.
function createClient(token) {
  const api = axios.create({
    baseURL: 'https://api.hubapi.com',
    headers: { Authorization: `Bearer ${token}` },
    timeout: 10000
  });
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

// Page through a GET endpoint and return all results.
async function getAll(api, url, limit) {
  const results = [];
  let after;
  do {
    const r = await api.get(url, { params: { limit, after } });
    results.push(...(r.data.results || []));
    after = r.data.paging?.next?.after;
  } while (after);
  return results;
}

// MATCH_PROPERTY value → { name, objectId, startDateTime }, for every Marketing Event that has it set.
async function loadEventMap(api) {
  const events = await getAll(api, '/marketing/marketing-events/2026-09', 100);
  const map = new Map();
  for (const ev of events) {
    const prop = (ev.customProperties || []).find(p => p.name === MATCH_PROPERTY);
    const key = clean(prop?.value);
    if (key && ev.eventName) {
      map.set(key, {
        name: ev.eventName,
        objectId: clean(ev.objectId || ev.id),
        startDateTime: ev.startDateTime
      });
    }
  }
  return map;
}

// Ensure the contact has an ATTENDED record on the marketing event (a REGISTERED record
// can't be added for walk-ins, see below). Returns { registration, attendance }:
// registration is 'already' (or 'failed' if the check failed); attendance is
// 'already' | 'marked' | 'failed'.
async function ensureParticipation(api, ev, contactId, contactLabel) {
  if (!ev.objectId) {
    console.error(`No objectId for event "${ev.name}"; cannot check participation`);
    return { registration: 'failed', attendance: 'failed' };
  }

  let states;
  try {
    const parts = await getAll(
      api,
      `/marketing/v3/marketing-events/participations/${ev.objectId}/breakdown?contactIdentifier=${encodeURIComponent(contactId)}`,
      100
    );
    states = new Set(parts
      .filter(p => String(p.associations?.contact?.contactId ?? contactId) === String(contactId))
      .map(p => p.properties?.attendanceState).filter(Boolean));
  } catch (e) {
    // Don't write if we can't confirm current state.
    console.error(`Participation check failed for "${ev.name}":`, errDetail(e));
    return { registration: 'failed', attendance: 'failed' };
  }

  const start = Date.parse(ev.startDateTime);
  const at = Number.isFinite(start) ? start : Date.now();

  const record = async (state, label, time) => {
    try {
      await api.post(`/marketing/v3/marketing-events/${ev.objectId}/attendance/${state}/create`, {
        inputs: [{ vid: Number(contactId), interactionDateTime: time }]
      });
      console.log(`Marked ${contactLabel} as ${label} at "${ev.name}"`);
      return 'marked';
    } catch (e) {
      console.error(`Mark ${label} failed for "${ev.name}":`, errDetail(e));
      return 'failed';
    }
  };

  // No registration record is written: HubSpot accepts a register call for a walk-in but
  // doesn't keep the record once there's an ATTENDED one, whether the register call comes
  // before or after it (tested 2026-12-17). Attending counts as registered;
  // registration_already therefore includes walk-ins with no REGISTERED record.
  const registration = 'already';
  if (states.has('REGISTERED')) {
    console.log(`${contactLabel} already registered for "${ev.name}"`);
  } else {
    console.log(`${contactLabel} has no registration record for "${ev.name}"; attendance implies registration`);
  }

  let attendance = 'already';
  if (states.has('ATTENDED')) {
    console.log(`${contactLabel} already marked attended at "${ev.name}"`);
  } else {
    attendance = await record('attend', 'attended', at);
  }

  return { registration, attendance };
}

// Sources and names of the Leads already associated with this contact.
async function loadExistingLeads(api, contactId) {
  const assocs = await getAll(api, `/crm/v4/objects/contacts/${contactId}/associations/leads`, 500);
  const leadIds = [...new Set(assocs.map(a => String(a.toObjectId)))];
  const sources = new Set();
  const names = new Set();

  for (let i = 0; i < leadIds.length; i += 100) {
    const r = await api.post('/crm/v3/objects/leads/batch/read', {
      properties: ['hs_lead_name', MATCH_PROPERTY],
      inputs: leadIds.slice(i, i + 100).map(id => ({ id }))
    });
    for (const lead of r.data.results || []) {
      const src = clean(lead.properties?.[MATCH_PROPERTY]);
      const name = clean(lead.properties?.hs_lead_name);
      if (src) sources.add(src);
      if (name) names.add(name);
    }
  }
  return { count: leadIds.length, sources, names };
}

// Primary associated company (or the first one); falls back to the contact's "Company name".
async function loadCompany(api, contactId, fallbackName) {
  try {
    const assocs = await getAll(api, `/crm/v4/objects/contacts/${contactId}/associations/companies`, 500);
    const primary =
      assocs.find(a => (a.associationTypes || []).some(t =>
        t.typeId === ASSOC_CONTACT_TO_PRIMARY_COMPANY || t.label === 'Primary')) || assocs[0];
    if (!primary) return { id: null, name: fallbackName };

    const id = String(primary.toObjectId);
    const co = await api.get(`/crm/v3/objects/companies/${id}`, { params: { properties: 'name' } });
    return { id, name: clean(co.data.properties?.name) || fallbackName };
  } catch (e) {
    console.error('Company lookup failed:', errDetail(e));
    return { id: null, name: fallbackName };
  }
}

// Make sure every given lead source is in the contact's events_registered
// (covers walk-ins registered manually on site, who never submitted the form).
// Returns { added, already, notOption, failed } — counts, plus notOption as a list.
async function ensureRegisteredSources(api, contactId, sources) {
  const result = { added: 0, already: 0, notOption: [], failed: 0 };
  if (!sources.length) return result;
  const norm = s => clean(s).toLowerCase();

  try {
    // Allowed options (a dropdown/checkbox rejects values that aren't options)
    const prop = await api.get(`/crm/v3/properties/contacts/${REG_PROP}`);
    const options = prop.data.type === 'enumeration' ? (prop.data.options || []) : null;
    const toValue = src => {
      if (!options) return src;
      const o = options.find(opt => norm(opt.value) === norm(src)) ||
                options.find(opt => norm(opt.label) === norm(src));
      return o ? o.value : null;
    };

    const c = await api.get(`/crm/v3/objects/contacts/${contactId}`, { params: { properties: REG_PROP } });
    const current = clean(c.data.properties?.[REG_PROP]);
    const values = splitValues(current);
    const have = new Set(values.map(norm));

    for (const src of sources) {
      const value = toValue(src);
      if (have.has(norm(src)) || (value && have.has(norm(value)))) {
        result.already++;
      } else if (!value) {
        console.error(`"${src}" isn't an option on ${REG_PROP}; can't add it`);
        result.notOption.push(src);
      } else {
        values.push(value);
        have.add(norm(value));
        result.added++;
      }
    }

    if (result.added) {
      await api.patch(`/crm/v3/objects/contacts/${contactId}`, {
        properties: { [REG_PROP]: values.join(';') }
      });
      console.log(`Added ${result.added} lead source(s) to ${REG_PROP}`);
    }
  } catch (e) {
    console.error(`${REG_PROP} update failed:`, errDetail(e));
    result.failed = result.added || sources.length - result.already - result.notOption.length;
    result.added = 0;
  }
  return result;
}

// IDs of Marketing Events already associated with the company, or null if the lookup failed.
async function loadCompanyEventIds(api, companyId) {
  try {
    const assocs = await getAll(
      api, `/crm/v4/objects/companies/${companyId}/associations/${MARKETING_EVENT_TYPE}`, 500);
    return new Set(assocs.map(a => String(a.toObjectId)));
  } catch (e) {
    console.error('Company → event association lookup failed:', errDetail(e));
    return null;
  }
}

// Ensure the company is associated with the marketing event.
// Returns 'already' | 'associated' | 'skipped' | 'failed'.
async function ensureCompanyOnEvent(api, ev, company, companyEventIds) {
  if (!company.id) return 'skipped';
  if (!ev.objectId) {
    console.error(`No objectId for event "${ev.name}"; cannot associate company`);
    return 'failed';
  }
  if (companyEventIds?.has(ev.objectId)) {
    console.log(`Company ${company.name} already associated with "${ev.name}"`);
    return 'already';
  }
  try {
    // Default (unlabeled) association; PUT is idempotent, so a failed lookup above is safe.
    // Empty JSON body: without it axios sends no Content-Type and HubSpot answers 415.
    await api.put(
      `/crm/v4/objects/companies/${company.id}/associations/default/${MARKETING_EVENT_TYPE}/${ev.objectId}`, {});
    companyEventIds?.add(ev.objectId);
    console.log(`Associated company ${company.name} with "${ev.name}"`);
    return 'associated';
  } catch (e) {
    console.error(`Company → event association failed for "${ev.name}":`, errDetail(e));
    return 'failed';
  }
}

// Names of the BLOCK_SEGMENTS the contact is in ('' if none). Throws if the lookup fails,
// so a vendor or staff member is never processed just because the check didn't work.
async function loadBlockedSegments(api, contactId) {
  const found = [];
  let after;
  do {
    const r = await api.get(`/crm/v3/lists/records/0-1/${contactId}/memberships`, {
      params: { ...(after && { after }) }
    });
    for (const m of r.data.results || []) {
      const name = BLOCK_SEGMENTS[String(m.listId)];
      if (name && !found.includes(name)) found.push(name);
    }
    after = r.data.paging?.next?.after;
  } while (after);
  return found.join(', ');
}

const EMPTY_OUTPUT = {
  blocked_segment: '',
  leads_created: 0, leads_skipped: 0, leads_failed: 0,
  registration_marked: 0, registration_already: 0, registration_failed: 0,
  attendance_marked: 0, attendance_already: 0, attendance_failed: 0,
  company_event_associated: 0, company_event_already: 0,
  company_event_skipped: 0, company_event_failed: 0,
  registered_added: 0, registered_already: 0, registered_failed: 0,
  registered_not_option: '',
  unmatched_sources: ''
};

exports.main = async (event, callback) => {
  // Newer HubSpot runtimes use the return value; older ones pass a callback.
  const finish = outputFields => {
    const result = { outputFields };
    if (typeof callback === 'function') callback(result);
    return result;
  };

  try {
    const token = process.env.HUBSPOTTOKEN;
    if (!token) throw new Error('HUBSPOTTOKEN secret missing or not selected in action');

    const api = createClient(token);
    const contactId = String(event.object.objectId);
    const contactLabel = clean(event.inputFields.email) || contactId;

    // Multi-select values are ";"-separated; drop blanks, duplicates and earlier years' values.
    const allAttended = [...new Set(splitValues(event.inputFields.events_attended))];
    const attended = allAttended.filter(v => !isOldSource(v));
    const skippedOld = allAttended.length - attended.length;
    if (skippedOld) console.log(`Skipped ${skippedOld} events_attended value(s) from before ${MIN_SOURCE_YEAR}`);

    if (!attended.length) {
      console.log(`No ${MIN_SOURCE_YEAR}+ events_attended values for contact ${contactLabel}`);
      return finish({ ...EMPTY_OUTPUT });
    }

    // Vendors / staff / manual additions: never mark attended, register or create Leads.
    const blocked = await loadBlockedSegments(api, contactId);
    if (blocked) {
      console.log(`Skipped ${contactLabel}: in block segment(s) ${blocked}`);
      return finish({ ...EMPTY_OUTPUT, blocked_segment: blocked });
    }

    const eventMap = await loadEventMap(api);
    console.log(`Loaded ${eventMap.size} events with ${MATCH_PROPERTY} populated`);

    const existing = await loadExistingLeads(api, contactId);
    console.log(`Contact ${contactLabel} has ${existing.count} existing lead(s)`);

    const company = await loadCompany(api, contactId, clean(event.inputFields.company));
    const companyEventIds = company.id ? await loadCompanyEventIds(api, company.id) : null;
    if (!company.id) console.log(`No associated company for ${contactLabel}; skipping company → event`);

    let created = 0;
    let skipped = 0;
    let failed = 0;
    const unmatched = [];
    const registration = { marked: 0, already: 0, failed: 0 };
    const attendance = { marked: 0, already: 0, failed: 0 };
    const companyEvent = { associated: 0, already: 0, skipped: 0, failed: 0 };
    const matchedSources = [];

    for (const source of attended) {
      const ev = eventMap.get(source);
      if (!ev) {
        unmatched.push(source);
        continue;
      }
      const eventName = ev.name;
      matchedSources.push(source);

      // Independent of lead dedupe: always make sure attendance is recorded.
      const part = await ensureParticipation(api, ev, contactId, contactLabel);
      registration[part.registration]++;
      attendance[part.attendance]++;
      companyEvent[await ensureCompanyOnEvent(api, ev, company, companyEventIds)]++;

      const leadName = `[Event]: ${company.name || 'Unknown Company'} - ${eventName}`;

      if (existing.sources.has(source) || existing.names.has(leadName)) {
        console.log(`Skipped duplicate for ${contactLabel}: ${source}`);
        skipped++;
        continue;
      }

      const associations = [{
        to: { id: contactId },
        types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: ASSOC_LEAD_TO_CONTACT }]
      }];
      if (company.id) {
        associations.push({
          to: { id: company.id },
          types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: ASSOC_LEAD_TO_COMPANY }]
        });
      }

      try {
        await api.post('/crm/v3/objects/leads', {
          properties: { hs_lead_name: leadName, [MATCH_PROPERTY]: source },
          associations
        });
        console.log('Lead created:', leadName);
        // Guard against two sources mapping to the same lead within one run.
        existing.sources.add(source);
        existing.names.add(leadName);
        created++;
      } catch (e) {
        console.error(`Lead create failed for "${source}":`, errDetail(e));
        failed++;
      }
    }

    if (unmatched.length) console.log(`Unmatched sources for ${contactLabel}: ${unmatched.join('; ')}`);

    // Attended implies registered: make sure events_registered has each matched source.
    const reg = await ensureRegisteredSources(api, contactId, matchedSources);

    return finish({
      blocked_segment: '',
      leads_created: created,
      leads_skipped: skipped,
      leads_failed: failed,
      registration_marked: registration.marked,
      registration_already: registration.already,
      registration_failed: registration.failed,
      attendance_marked: attendance.marked,
      attendance_already: attendance.already,
      attendance_failed: attendance.failed,
      company_event_associated: companyEvent.associated,
      company_event_already: companyEvent.already,
      company_event_skipped: companyEvent.skipped,
      company_event_failed: companyEvent.failed,
      registered_added: reg.added,
      registered_already: reg.already,
      registered_failed: reg.failed,
      registered_not_option: reg.notOption.join('; '),
      unmatched_sources: unmatched.join('; ')
    });
  } catch (e) {
    console.error('Fatal:', errDetail(e));
    throw e;
  }
};