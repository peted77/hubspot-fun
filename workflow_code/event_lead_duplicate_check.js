// Workflow: [Workflow]: Create Event Lead (1767740804), first step.
// Decides whether the workflow should create an event Lead. It skips the Lead when:
//   - the contact is in a block segment (vendors, Alchemy staff), or
//   - the contact already has a Lead for the event (repeat form submission).
//
// Input:  recent_conversion_event_name, e.g.
//         "Houston Alchemy Affair: 20261203 [EVENT]: Houston Alchemy Affair"
// Output: skip_lead     "true" | "false"  (the workflow branches on this)
//         skip_reason   "blocked" | "duplicate" | ""
//         blocked_segment  names of the block segments the contact is in
//         is_duplicate  "true" | "false"
//         matched_lead  id of the existing Lead, if any
//         event_key     the "YYYYMMDD [EVENT]: ..." part used for matching
//         check_error   set when a check failed; that check then counts as passed,
//                       so a real registration still gets its Lead (the audit
//                       deletes any blocked contact's Lead it finds later)
//
// A Lead counts as a duplicate when either:
//   - its name ends with the event key (form Leads end with the conversion name,
//     post-event Leads end with the marketing event name), or
//   - its marketing_lead_source equals the source of the marketing event with
//     that name.

const axios = require('axios');

const MATCH_PROPERTY = 'marketing_lead_source';

// Keep this the same as BLOCK_SEGMENTS in post-event-attendee-update.js and
// event_registration_audit.js.
const BLOCK_SEGMENTS = {
  187: '[Block]: Vendors (Use)',
  72: '[Block]: Alchemy Emails'
};
const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
const norm = v => clean(v).toLowerCase();

async function getAll(api, path, limit = 100) {
  const out = [];
  let after;
  do {
    const r = await api.get(path, { params: { limit, ...(after ? { after } : {}) } });
    out.push(...(r.data.results || []));
    after = r.data.paging?.next?.after;
  } while (after);
  return out;
}

// Names of the BLOCK_SEGMENTS the contact is in ('' if none).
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

const errDetail = e => (e.response ? `${e.response.status} ${JSON.stringify(e.response.data)}` : e.message);

// Source of the marketing event whose name equals the event key, if any.
async function findEventSource(api, eventKey) {
  const events = await getAll(api, '/marketing/v3/marketing-events');
  const ev = events.find(e => norm(e.eventName) === norm(eventKey));
  const prop = (ev?.customProperties || []).find(p => p.name === MATCH_PROPERTY);
  return clean(prop?.value);
}

exports.main = async (event, callback) => {
  const contactId = event.object.objectId;
  const conversion = clean(event.inputFields.recent_conversion_event_name);
  const eventKey = clean((conversion.match(/\d{8}\s*\[EVENT\].*$/i) || [conversion])[0]);
  const out = {
    skip_lead: 'false', skip_reason: '', blocked_segment: '',
    is_duplicate: 'false', matched_lead: '', event_key: eventKey, check_error: ''
  };
  const errors = [];

  const api = axios.create({
    baseURL: 'https://api.hubapi.com',
    headers: { Authorization: `Bearer ${process.env.HUBSPOTTOKEN}` },
    timeout: 8000
  });

  // 1. Block segments.
  try {
    out.blocked_segment = await loadBlockedSegments(api, contactId);
  } catch (e) {
    errors.push(`block check: ${errDetail(e)}`);
    console.error(`Block segment check failed for contact ${contactId}: ${errDetail(e)}`);
  }
  if (out.blocked_segment) {
    console.log(`Contact ${contactId} is in ${out.blocked_segment}; no Lead for "${eventKey}"`);
    return callback({ outputFields: { ...out, skip_lead: 'true', skip_reason: 'blocked' } });
  }

  // 2. Existing Lead for this event.
  if (!eventKey) {
    console.log(`Contact ${contactId}: no conversion name; treating as new`);
  } else {
    try {
      const assocs = await getAll(api, `/crm/v4/objects/contacts/${contactId}/associations/leads`, 500);
      const leadIds = [...new Set(assocs.map(a => String(a.toObjectId)))];
      const leads = [];
      for (let i = 0; i < leadIds.length; i += 100) {
        const r = await api.post('/crm/v3/objects/leads/batch/read', {
          properties: ['hs_lead_name', MATCH_PROPERTY],
          inputs: leadIds.slice(i, i + 100).map(id => ({ id }))
        });
        leads.push(...(r.data.results || []));
      }

      const key = norm(eventKey);
      let match = leads.find(l => norm(l.properties?.hs_lead_name).endsWith(key));
      if (!match && leads.length) {
        const source = await findEventSource(api, eventKey);
        if (source) match = leads.find(l => norm(l.properties?.[MATCH_PROPERTY]) === norm(source));
      }

      if (match) {
        console.log(`Contact ${contactId}: Lead ${match.id} already exists for "${eventKey}" (${match.properties?.hs_lead_name}); skipping`);
        return callback({ outputFields: {
          ...out, skip_lead: 'true', skip_reason: 'duplicate', is_duplicate: 'true',
          matched_lead: String(match.id), check_error: errors.join(' | ').slice(0, 500)
        } });
      }
      console.log(`Contact ${contactId}: ${leads.length} Lead(s), none for "${eventKey}"`);
    } catch (e) {
      errors.push(`duplicate check: ${errDetail(e)}`);
      console.error(`Duplicate check failed for contact ${contactId}: ${errDetail(e)}`);
    }
  }

  // Not blocked and no existing Lead (or a check failed): create the Lead.
  return callback({ outputFields: { ...out, check_error: errors.join(' | ').slice(0, 500) } });
};
