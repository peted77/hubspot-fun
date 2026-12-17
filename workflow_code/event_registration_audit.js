// Event registration audit: a custom code action for a separate, manually run workflow
// (enroll the contacts to audit, e.g. "is member of list").
//
// For every event form the contact has submitted, it checks that:
//   1. the contact is registered for (or attended) the matching marketing event
//   2. the contact's primary company is associated with that event
//   3. the event's lead source is in the contact's events_registered property
//
// Contacts in a BLOCK_SEGMENTS segment (vendors, Alchemy staff) are handled differently:
// they shouldn't be registered for or attend anything, so instead of the checks above the
// audit finds their open registrations, the event lead sources in events_registered and
// events_attended, and their Leads for those events.
//
// FIX_ISSUES = false only reports. true also fixes what it safely can, using the same
// calls as the live registration flow: registers, associates and adds lead sources for
// normal contacts; for blocked contacts it cancels registrations, removes the lead sources
// from events_registered and events_attended, and deletes the matching Leads.
// Cancelled registrations of normal contacts are reported, never re-registered.
//
// No input fields needed. Outputs: audit_result, audit_mode, audit_notes, blocked_segment,
// event_forms_checked, ok_count, issue_count, fixed_count.

const axios = require('axios');

// ============================== Settings ==============================

// false = report only; true = also fix missing registrations, company links and lead sources
const FIX_ISSUES = true;

// true = only audit forms whose name matches EVENT_FORM_REGEX (skips newsletters etc.)
const EVENT_FORMS_ONLY = true;
const EVENT_FORM_REGEX = /\[EVENT\]/i;

// Keep these the same as the live registration flow
const EVENT_SOURCE_PROP = 'marketing_lead_source';
const STRIP_FORM_PREFIX = false;
const PREFIX_REGEX = /^\d{8}\s*\[EVENT\]:\s*/i;
const REG_PROP = 'events_registered';
// A lead source found here also counts as present (an attendee doesn't need it in both)
const ATT_PROP = 'events_attended';

// Backup match when a form's name doesn't match an event's name (or matches several):
// use the event that has the same date as the form (form "YYYYMMDD [EVENT]: ..." vs the
// event's name prefix or start date) AND whose lead source is in the contact's
// events_registered or events_attended. Only used if exactly one event fits.
const BACKUP_MATCH_BY_LEAD_SOURCE = true;
const FORM_DATE_REGEX = /^(\d{8})/;

// Only audit 2026 onward. A form counts if the YYYYMMDD at the start of its name is on or
// after this date (or, with no date in the name, if it was submitted on or after it).
// Events Attended values count if their leading year ("2026-Event-...") is this year or later;
// values without a leading year are always checked.
const AUDIT_SINCE = '2026-01-01';
const SOURCE_YEAR_REGEX = /^(\d{4})-/;

// Optional end of the form window, for running the audit in batches (exclusive).
// '' = no end date. Example, November only: AUDIT_SINCE = '2026-11-01', AUDIT_UNTIL = '2026-12-01'.
// Only limits which forms are checked; the Events Attended check (ATTENDED_MUST_BE_REGISTERED)
// still looks at the contact's in-scope values from AUDIT_SINCE's year onward.
const AUDIT_UNTIL = '';

// true = every (in-scope) Events Attended value must also be in Events Registered
const ATTENDED_MUST_BE_REGISTERED = true;

// true = leave webinars out of the audit: forms named "[Webinar]" and Events Attended
// values like "2026-Webinar-ITL Series" are not checked or fixed
const SKIP_WEBINARS = true;
const WEBINAR_FORM_REGEX = /\[Webinar\]/i;
const WEBINAR_VALUE_REGEX = /^\d{4}-Webinar-/i;

// true = check (and with FIX_ISSUES, fix) the company-to-event association
const CHECK_COMPANY = true;

// Contacts in these segments (list ID: name) must not be registered for or attend events.
// The API can't delete participation records, so FIX_ISSUES marks open registrations
// cancelled and leaves ATTENDED records as they are; the lead sources are removed from
// events_registered and events_attended, and the matching Leads deleted. The
// company-to-event association is left alone (other people from that company may attend).
// Keep this list the same in event_registration_flow_merged.js and post-event-attendee-update.js.
const BLOCK_SEGMENTS = {
  187: '[Block]: Vendors (Use)',
  72: '[Block]: Alchemy Emails'
};
// true = for blocked contacts, also remove those events' lead sources from events_registered
// and events_attended
const REMOVE_BLOCKED_LEAD_SOURCES = true;

// Time budget: HubSpot stops a custom code action at 20s, so stop first and report "incomplete"
const TIME_BUDGET_MS = 17000;
const REQUEST_TIMEOUT_MS = 6000;
const MIN_REQUEST_MS = 1000;
const NEXT_FORM_MIN_MS = 4000; // keep time for the final events_registered update

// Caches, reused by warm Lambda instances across contacts
const CACHE_TTL_MS = 10 * 60 * 1000;
const MISS_REFRESH_MIN_MS = 60 * 1000;
let eventCache = { at: 0, events: [] };
let optionsCache = { at: 0, options: null }; // options = null: not a dropdown/checkbox property
let formsCache = { at: 0, names: [] };

// ============================== Helpers ==============================

const isRetryable = (err) => {
  const s = err.response?.status;
  return s === 429 || (s >= 500 && s < 600) || !err.response;
};

// Errors that end the run: out of time, or worth a HubSpot retry (429/5xx/network)
const rethrowIfFatal = (err) => {
  if (err.outOfTime || isRetryable(err)) throw err;
};

const outOfTimeError = () => {
  const err = new Error('Out of time');
  err.outOfTime = true;
  return err;
};

const norm = (s) => (s || '').trim().toLowerCase();

const toTime = (s) => {
  const t = typeof s === 'number' ? s : Date.parse(s || '');
  return Number.isNaN(t) ? null : t;
};

// A contact counts as registered with a REGISTERED or ATTENDED record, or a NO_SHOW: HubSpot
// turns a registration for a past event into NO_SHOW when the contact didn't attend.
const isRegistered = (states) => states.has('REGISTERED') || states.has('ATTENDED') || states.has('NO_SHOW');

const readSource = (props) => {
  const value = (props || []).find(p => p.name === EVENT_SOURCE_PROP)?.value;
  return value ? String(value).trim() : null;
};

// Several events share the form's name (e.g. a recurring event). Pick the one the contact
// most likely registered for, judged at the time they submitted the form:
//   1. Ignore cancelled events. If exactly one is left, use it.
//   2. Keep events that hadn't ended when the form was submitted (no dates = can't rule out).
//      If exactly one is left, use it.
//   3. If they all have start dates and one starts strictly first, use it.
// Otherwise return { reason }.
const pickEvent = (matches, at) => {
  if (matches.length === 1) return { event: matches[0] };

  const active = matches.filter(e => !e.eventCancelled);
  if (active.length === 1) return { event: active[0] };
  if (active.length === 0) return { reason: 'all cancelled' };

  const candidates = active.filter(e => {
    const end = toTime(e.endDateTime) ?? toTime(e.startDateTime);
    return end === null || end >= at;
  });
  if (candidates.length === 1) return { event: candidates[0] };
  if (candidates.length === 0) return { reason: 'all ended before the form was submitted' };

  if (candidates.some(e => toTime(e.startDateTime) === null)) return { reason: 'some have no start date' };
  const sorted = [...candidates].sort((a, b) => toTime(a.startDateTime) - toTime(b.startDateTime));
  if (toTime(sorted[0].startDateTime) === toTime(sorted[1].startDateTime)) return { reason: 'same start time' };
  return { event: sorted[0] };
};

// The "Recent Conversion" property stores "<page title>: <form name>" (or just the form
// name). Match it against the account's form names; the longest match wins.
const formNameFromConversion = (value, formNames) => {
  const v = norm(value);
  let best = null;
  for (const name of formNames) {
    const n = norm(name);
    if (n && (v === n || v.endsWith(': ' + n)) && (!best || n.length > norm(best).length)) best = name;
  }
  return best;
};

// Match a lead source to a property option by internal value, then by label.
const findOptionValue = (source) => {
  const s = norm(source);
  const o = optionsCache.options.find(opt => norm(opt.value) === s) ||
            optionsCache.options.find(opt => norm(opt.label) === s);
  return o ? o.value : null;
};

// ================================ Main ================================

exports.main = async (event) => {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const timeLeft = () => deadline - Date.now();
  const contactId = event.object.objectId;

  const api = axios.create({
    baseURL: 'https://api.hubapi.com',
    headers: { Authorization: `Bearer ${process.env.HUBSPOTTOKEN}` }
  });

  // Every request refuses to start without enough time left; its timeout is capped at what remains
  const request = async (method, url, body, config = {}) => {
    const remaining = timeLeft();
    if (remaining < MIN_REQUEST_MS) throw outOfTimeError();
    const cfg = { ...config, timeout: Math.min(REQUEST_TIMEOUT_MS, remaining) };
    try {
      return await (body === undefined ? api[method](url, cfg) : api[method](url, body, cfg));
    } catch (err) {
      if (!err.response && timeLeft() < MIN_REQUEST_MS) throw outOfTimeError();
      throw err;
    }
  };
  const http = {
    get: (url, config) => request('get', url, undefined, config),
    post: (url, body) => request('post', url, body),
    put: (url, body) => request('put', url, body),
    patch: (url, body) => request('patch', url, body),
    delete: (url) => request('delete', url)
  };

  const logErr = (label, err) =>
    console.log(label, err.outOfTime ? 'out of time' : (err.response?.status || err.code),
      JSON.stringify(err.response?.data));
  const errCode = (err) => err.response?.status || err.code || 'unknown';

  // --- Findings ---
  const issues = []; // { what, issue, fixed, info }
  // info = true: shown in the notes but not a problem (doesn't affect audit_result)
  const note = (what, issue, info = false) => {
    const entry = { what, issue, fixed: false, info };
    issues.push(entry);
    return entry;
  };
  let blockedSegment = '';
  let checked = 0;
  let okCount = 0;
  let totalForms = 0;

  const finish = (override) => {
    const problems = issues.filter(i => !i.info);
    const open = problems.filter(i => !i.fixed);
    const fixedCount = problems.length - open.length;
    const result = override?.result ||
      (open.length ? 'issues_found' : fixedCount ? 'fixed' : 'ok');
    // One line per event: "Event name: problem one, problem two (fixed)"
    const grouped = new Map();
    issues.forEach(i => {
      if (!grouped.has(i.what)) grouped.set(i.what, []);
      grouped.get(i.what).push(`${i.issue}${i.fixed ? ' (fixed)' : ''}`);
    });
    const lines = [...grouped].map(([what, list]) => `${what}: ${list.join(', ')}`);
    if (blockedSegment) lines.unshift(`Blocked contact (${blockedSegment})`);
    if (override?.message) lines.push(override.message);
    let notes = lines.join('; ');
    if (notes.length > 60000) notes = notes.slice(0, 60000) + ' ...(truncated)';
    console.log(`Audit ${result}: ${checked} of ${totalForms} checked, ` +
      `${okCount} ok, ${problems.length} issues, ${fixedCount} fixed`);
    lines.forEach(l => console.log('  ' + l));
    return {
      outputFields: {
        audit_result: result,
        audit_mode: FIX_ISSUES ? 'fix' : 'report',
        audit_notes: notes,
        blocked_segment: blockedSegment,
        event_forms_checked: checked,
        ok_count: okCount,
        issue_count: problems.length,
        fixed_count: fixedCount
      }
    };
  };

  // ======================= Shared lookups (both audit types) =======================

  // Marketing event list (cached)
  const loadEvents = async () => {
    let all = [];
    let after;
    do {
      const { data } = await http.get('/marketing/v3/marketing-events', {
        params: { limit: 100, ...(after && { after }) }
      });
      all = all.concat(data.results || []);
      after = data.paging?.next?.after;
    } while (after);
    eventCache = { at: Date.now(), events: all };
    console.log(`Event cache refreshed: ${all.length} events`);
  };
  const ensureEvents = async () => {
    if (Date.now() - eventCache.at >= CACHE_TTL_MS) await loadEvents();
  };
  const findMatches = (target) => eventCache.events.filter(e => norm(e.eventName) === target);
  const lookupEvent = async (target) => {
    await ensureEvents();
    let matches = findMatches(target);
    if (matches.length === 0 && Date.now() - eventCache.at >= MISS_REFRESH_MIN_MS) {
      await loadEvents();
      matches = findMatches(target);
    }
    return matches;
  };

  // All the contact's event participations: eventId -> { states: Set, name }
  const loadParticipations = async () => {
    const map = new Map();
    let after;
    do {
      const { data } = await http.get(
        `/marketing/v3/marketing-events/participations/contacts/${contactId}/breakdown`,
        { params: { limit: 100, ...(after && { after }) } }
      );
      for (const r of data.results || []) {
        const ev = r.associations?.marketingEvent;
        const state = r.properties?.attendanceState;
        if (!ev?.marketingEventId || !state) continue;
        const key = String(ev.marketingEventId);
        if (!map.has(key)) map.set(key, { states: new Set(), name: ev.name || '' });
        map.get(key).states.add(state);
      }
      after = data.paging?.next?.after;
    } while (after);
    return map;
  };

  // The contact's events_registered value, and the property's allowed options
  const readRegistered = async () => {
    const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
      params: { properties: REG_PROP }
    });
    return data.properties?.[REG_PROP] || '';
  };
  const ensureOptions = async () => {
    try {
      if (Date.now() - optionsCache.at >= CACHE_TTL_MS) {
        const { data } = await http.get(`/crm/v3/properties/contacts/${REG_PROP}`);
        optionsCache = {
          at: Date.now(),
          options: data.type === 'enumeration' ? (data.options || []) : null
        };
      }
    } catch (err) {
      logErr('Property options lookup failed, not checking options:', err);
      rethrowIfFatal(err);
    }
  };

  // An event's lead source, from the cached list or (if the list has no custom properties) the event
  const sourceForEvent = async (ev, eventId) => {
    let source = readSource(ev?.customProperties);
    if (!source && (!ev || !ev.customProperties)) {
      try {
        const { data } = await http.get(`/marketing/v3/marketing-events/${eventId}`);
        source = readSource(data.customProperties);
      } catch (err) {
        logErr(`Event lookup failed (${eventId}):`, err);
        rethrowIfFatal(err);
      }
    }
    return source;
  };

  // =================== 0. Is the contact in a block segment? ===================
  try {
    const found = new Set();
    let after;
    do {
      const { data } = await http.get(`/crm/v3/lists/records/0-1/${contactId}/memberships`, {
        params: { ...(after && { after }) }
      });
      (data.results || []).forEach(m => {
        const name = BLOCK_SEGMENTS[String(m.listId)];
        if (name) found.add(name);
      });
      after = data.paging?.next?.after;
    } while (after);
    blockedSegment = [...found].join(', ');
  } catch (err) {
    logErr('Segment membership lookup failed:', err);
    rethrowIfFatal(err);
    // Auditing without knowing could report (or, in fix mode, register) a vendor or staff member
    return finish({
      result: 'error',
      message: `couldn't check the block segments (${errCode(err)}), nothing was checked`
    });
  }

  if (blockedSegment) {
    // ===== Blocked contact: undo registrations, attended values and event Leads =====
    // 1. Open registrations (REGISTERED, not ATTENDED, not CANCELLED) are cancelled.
    //    Participation records can't be deleted; ATTENDED records are left as they are.
    // 2. Every event lead source is removed from events_registered AND events_attended:
    //    sources of events the contact has participation records for (any year), plus
    //    in-scope field values (AUDIT_SINCE's year onward, no webinars) that are an event's
    //    marketing_lead_source.
    // 3. Leads on the contact whose marketing_lead_source is one of those sources are deleted
    //    (archived: restorable from the HubSpot recycle bin).
    const labels = []; // events checked; "ok" = no problem noted against it
    const finishBlocked = (override) => {
      okCount = labels.filter(l => !issues.some(i => i.what === l && !i.info)).length;
      return finish(override);
    };
    const sinceYearBlocked = Number(AUDIT_SINCE.slice(0, 4));
    const valueInScope = (v) => {
      const year = v.match(SOURCE_YEAR_REGEX)?.[1];
      if (year && Number(year) < sinceYearBlocked) return false;
      return !(SKIP_WEBINARS && WEBINAR_VALUE_REGEX.test(v));
    };
    // ";"-separated, but some integrations wrote ", " between values: split on ", YYYY-" too
    const splitField = (s) => (s || '').split(/;|,\s*(?=\d{4}-)/).map(v => v.trim()).filter(Boolean);
    const readFields = async () => {
      const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
        params: { properties: `${REG_PROP},${ATT_PROP}` }
      });
      return { reg: data.properties?.[REG_PROP] || '', att: data.properties?.[ATT_PROP] || '' };
    };

    try {
      const participations = await loadParticipations();
      await ensureEvents();
      const fields = await readFields();

      // source (normalised) -> label of its event, for every event lead source to undo
      const sources = new Map();
      const toCancel = []; // { eventId, entry }

      for (const [eventId, p] of participations) {
        checked++;
        const ev = eventCache.events.find(e => String(e.objectId) === eventId);
        const label = ev?.eventName || p.name || `event ${eventId}`;
        const source = await sourceForEvent(ev, eventId);
        labels.push(label);
        // Webinar sources (SKIP_WEBINARS): their fields and Leads are left alone
        if (source && !(SKIP_WEBINARS && WEBINAR_VALUE_REGEX.test(source))) sources.set(norm(source), label);

        if (p.states.has('ATTENDED')) {
          note(label, 'attended record (left as is, the API can\'t delete it)', true);
        } else if (p.states.has('REGISTERED') && !p.states.has('CANCELLED')) {
          toCancel.push({ eventId, entry: note(label, 'registered') });
        } else if (p.states.has('NO_SHOW') && !p.states.has('CANCELLED') &&
                   (toTime(ev?.startDateTime) ?? 0) >= Date.parse(`${AUDIT_SINCE}T00:00:00Z`)) {
          // HubSpot turns a past registration into NO_SHOW, so it's still a registration.
          // Only for events from AUDIT_SINCE on, so older history isn't rewritten.
          toCancel.push({ eventId, entry: note(label, 'registered (no-show)') });
        }
      }

      // In-scope field values that are an event's lead source (no participation record needed)
      const eventBySource = new Map();
      eventCache.events.forEach(e => {
        const s = readSource(e.customProperties);
        if (s && !eventBySource.has(norm(s))) eventBySource.set(norm(s), e.eventName || s);
      });
      const unmatchedNoted = new Set();
      for (const [prop, value] of [[REG_PROP, fields.reg], [ATT_PROP, fields.att]]) {
        for (const v of splitField(value)) {
          const key = norm(v);
          if (sources.has(key) || !valueInScope(v)) continue;
          if (!eventBySource.has(key)) {
            // Not an event's lead source (typo, renamed event...): shown, but not removed
            if (!unmatchedNoted.has(key)) {
              unmatchedNoted.add(key);
              note(`${prop} value "${v}"`, 'no event has this lead source (left as is)', true);
            }
            continue;
          }
          const label = eventBySource.get(key);
          sources.set(key, label);
          if (!labels.includes(label)) { labels.push(label); checked++; }
        }
      }
      totalForms = labels.length;
      if (!sources.size && !toCancel.length) return finishBlocked();

      // --- 1. Cancel open registrations (fix mode) ---
      if (FIX_ISSUES) {
        for (const c of toCancel) {
          try {
            await http.post(`/marketing/v3/marketing-events/${c.eventId}/attendance/cancel/create`, {
              inputs: [{ vid: Number(contactId), interactionDateTime: Date.now() }]
            });
            c.entry.fixed = true;
          } catch (err) {
            logErr(`Cancel failed (${c.eventId}):`, err);
            rethrowIfFatal(err);
            c.entry.issue += ` (cancel failed: ${errCode(err)})`;
          }
        }
      }

      // --- 2. Remove the sources from events_registered and events_attended ---
      if (REMOVE_BLOCKED_LEAD_SOURCES && sources.size) {
        const fieldEntries = [];
        for (const [prop, value] of [[REG_PROP, fields.reg], [ATT_PROP, fields.att]]) {
          for (const v of splitField(value)) {
            if (sources.has(norm(v))) fieldEntries.push(note(sources.get(norm(v)), `"${v}" in ${prop}`));
          }
        }
        if (FIX_ISSUES && fieldEntries.length) {
          // Re-read right before writing so a change in the meantime isn't overwritten
          const latest = await readFields();
          const strip = (s) => splitField(s).filter(v => !sources.has(norm(v))).join(';');
          const update = {};
          if (strip(latest.reg) !== latest.reg) update[REG_PROP] = strip(latest.reg);
          if (strip(latest.att) !== latest.att) update[ATT_PROP] = strip(latest.att);
          try {
            if (Object.keys(update).length) {
              await http.patch(`/crm/v3/objects/contacts/${contactId}`, { properties: update });
            }
            fieldEntries.forEach(e => { e.fixed = true; });
          } catch (err) {
            logErr('Contact update failed:', err);
            rethrowIfFatal(err);
            fieldEntries.forEach(e => { e.issue += ` (removal failed: ${errCode(err)})`; });
          }
        }
      }

      // --- 3. Delete the contact's Leads for those events ---
      if (sources.size) {
        const leadIds = [];
        let after;
        do {
          const { data } = await http.get(`/crm/v4/objects/contacts/${contactId}/associations/leads`, {
            params: { limit: 500, ...(after && { after }) }
          });
          (data.results || []).forEach(r => leadIds.push(String(r.toObjectId)));
          after = data.paging?.next?.after;
        } while (after);

        for (let i = 0; i < leadIds.length; i += 100) {
          const { data } = await http.post('/crm/v3/objects/leads/batch/read', {
            properties: ['hs_lead_name', EVENT_SOURCE_PROP],
            inputs: leadIds.slice(i, i + 100).map(id => ({ id }))
          });
          for (const lead of data.results || []) {
            const src = norm(lead.properties?.[EVENT_SOURCE_PROP]);
            if (!src || !sources.has(src)) continue;
            const entry = note(sources.get(src),
              `Lead "${lead.properties?.hs_lead_name || lead.id}" (${lead.id})`);
            if (!FIX_ISSUES) continue;
            try {
              await http.delete(`/crm/v3/objects/leads/${lead.id}`);
              entry.fixed = true;
            } catch (err) {
              logErr(`Lead delete failed (${lead.id}):`, err);
              rethrowIfFatal(err);
              entry.issue += ` (delete failed: ${errCode(err)})`;
            }
          }
        }
      }
    } catch (err) {
      if (!err.outOfTime) throw err;
      return finishBlocked({
        result: 'incomplete',
        message: `ran out of time after checking ${checked} of ${totalForms} events; run the audit again for this contact`
      });
    }
    return finishBlocked();
  }

  // =================== 1. The contact's form submissions ===================
  // Primary: legacy v1 contact profile. Fallback if v1 refuses: v3 "Recent Conversion" history.
  const fromV1 = async () => {
    const { data } = await http.get(`/contacts/v1/contact/vid/${contactId}/profile`, {
      params: {
        formSubmissionMode: 'all',
        showListMemberships: false,
        propertyMode: 'value_only',
        property: 'email'
      }
    });
    return (data['form-submissions'] || []).map(s => ({ name: s.title || '', timestamp: s.timestamp }));
  };

  const loadFormNames = async () => {
    if (Date.now() - formsCache.at < CACHE_TTL_MS) return formsCache.names;
    let names = [];
    let after;
    do {
      const { data } = await http.get('/marketing/v3/forms', {
        params: { limit: 100, ...(after && { after }) }
      });
      names = names.concat((data.results || []).map(f => f.name).filter(Boolean));
      after = data.paging?.next?.after;
    } while (after);
    formsCache = { at: Date.now(), names };
    return names;
  };

  const fromV3 = async () => {
    const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
      params: { propertiesWithHistory: 'recent_conversion_event_name' }
    });
    const history = data.propertiesWithHistory?.recent_conversion_event_name || [];
    let accountForms = [];
    try {
      accountForms = await loadFormNames();
    } catch (err) {
      logErr('Forms list failed, using conversion names as they are:', err);
      rethrowIfFatal(err);
    }
    return history.map(h => ({
      name: formNameFromConversion(h.value, accountForms) || (h.value || '').trim(),
      timestamp: toTime(h.timestamp)
    }));
  };

  let subs;
  try {
    try {
      subs = await fromV1();
    } catch (err) {
      if (err.outOfTime || isRetryable(err)) throw err;
      logErr('Legacy v1 contact lookup failed, falling back to v3 property history:', err);
      subs = await fromV3();
    }
  } catch (err) {
    logErr(`Form submission lookup failed (${contactId}):`, err);
    throw err; // fail the action (HubSpot retries 429/5xx) rather than report a false "ok"
  }

  // Latest submission time per event form (AUDIT_SINCE onward), newest first
  const sinceDate = AUDIT_SINCE.replace(/-/g, '');   // "20260101"
  const sinceTime = Date.parse(`${AUDIT_SINCE}T00:00:00Z`);
  const sinceYear = Number(AUDIT_SINCE.slice(0, 4));
  const untilDate = AUDIT_UNTIL ? AUDIT_UNTIL.replace(/-/g, '') : '99999999';
  const untilTime = AUDIT_UNTIL ? Date.parse(`${AUDIT_UNTIL}T00:00:00Z`) : Infinity;
  const inScope = (name, timestamp) => {
    const date = name.match(FORM_DATE_REGEX)?.[1];
    return date ? date >= sinceDate && date < untilDate : timestamp >= sinceTime && timestamp < untilTime;
  };
  const lastSubmitted = new Map();
  let skippedOld = 0;
  for (const s of subs) {
    const name = (s.name || '').trim();
    if (!name || s.timestamp == null) continue;
    if (EVENT_FORMS_ONLY && !EVENT_FORM_REGEX.test(name)) continue;
    if (SKIP_WEBINARS && WEBINAR_FORM_REGEX.test(name)) continue;
    if (!inScope(name, s.timestamp)) { skippedOld++; continue; }
    lastSubmitted.set(name, Math.max(lastSubmitted.get(name) || 0, s.timestamp));
  }
  if (skippedOld) console.log(`Skipped ${skippedOld} event form submissions outside ${AUDIT_SINCE}${AUDIT_UNTIL ? ` to ${AUDIT_UNTIL}` : ' onward'}`);
  const formList = [...lastSubmitted.entries()].sort((a, b) => b[1] - a[1]);
  totalForms = formList.length;
  // No early return when there are no forms: the Events Attended check below still runs

  try {
    // =================== 2. Contact-level data (loaded once) ===================

    const participations = await loadParticipations();

    // Primary company and the events it's already associated with
    let companyId = null;
    const companyEvents = new Set();
    if (CHECK_COMPANY) {
      const { data } = await http.get(
        `/crm/v4/objects/contacts/${contactId}/associations/companies`,
        { params: { limit: 100 } }
      );
      const results = data.results || [];
      const primary =
        results.find(r =>
          (r.associationTypes || []).some(t => t.category === 'HUBSPOT_DEFINED' && t.typeId === 1)
        ) || results[0];
      if (primary) {
        companyId = primary.toObjectId;
        let after;
        do {
          const { data: assoc } = await http.get(
            `/crm/v4/objects/companies/${companyId}/associations/marketing_events`,
            { params: { limit: 500, ...(after && { after }) } }
          );
          (assoc.results || []).forEach(r => companyEvents.add(String(r.toObjectId)));
          after = assoc.paging?.next?.after;
        } while (after);
      } else {
        console.log('Contact has no company, skipping company checks');
      }
    }

    // Current events_registered and events_attended values, and events_registered's options
    const splitValues = (s) => (s || '').split(/\s*;\s*/).map(v => v.trim()).filter(Boolean);
    let attendedList = [];
    const regValues = new Set();   // events_registered (normalized)
    const knownValues = new Set(); // events_registered + events_attended, for the backup match
    {
      const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
        params: { properties: `${REG_PROP},${ATT_PROP}` }
      });
      splitValues(data.properties?.[REG_PROP]).forEach(v => { regValues.add(norm(v)); knownValues.add(norm(v)); });
      attendedList = splitValues(data.properties?.[ATT_PROP]);
      attendedList.forEach(v => knownValues.add(norm(v)));
    }
    await ensureOptions();

    // Lead sources missing from events_registered, one note per value (a value can be missing
    // both for a form's event and because it's in events_attended)
    const missingReg = new Map(); // normalized value -> entry
    const noteMissing = (label, value, why) => {
      const key = norm(value);
      if (regValues.has(key) || missingReg.has(key)) return;
      const optionValue = optionsCache.options ? findOptionValue(value) : value;
      if (!optionValue) {
        missingReg.set(key, note(label, `lead source "${value}" missing from ${REG_PROP}${why}, and isn't an option on it`));
        return;
      }
      if (regValues.has(norm(optionValue))) return;
      const entry = note(label, `lead source "${value}" missing from ${REG_PROP}${why}`);
      missingReg.set(key, entry);
      if (FIX_ISSUES) pendingSources.push({ value: optionValue, entry });
    };
    const pendingSources = []; // { value, entry } to add to events_registered in one update

    // Backup match (see BACKUP_MATCH_BY_LEAD_SOURCE). pool = events to choose from.
    const backupMatch = async (form, pool) => {
      if (!BACKUP_MATCH_BY_LEAD_SOURCE || knownValues.size === 0) return null;
      const date = form.match(FORM_DATE_REGEX)?.[1];
      if (!date) return null;
      const sameDate = pool.filter(e => {
        const nameDate = (e.eventName || '').match(FORM_DATE_REGEX)?.[1];
        const start = toTime(e.startDateTime);
        const startDate = start === null ? null : new Date(start).toISOString().slice(0, 10).replace(/-/g, '');
        return !e.eventCancelled && (nameDate === date || startDate === date);
      });
      const fits = [];
      for (const e of sameDate) {
        const source = await sourceForEvent(e, String(e.objectId));
        if (source && knownValues.has(norm(source))) fits.push(e);
      }
      return fits.length === 1 ? fits[0] : null;
    };

    // ======================== 3. Check each event form ========================
    const seenEvents = new Set();

    for (const [form, submittedAt] of formList) {
      if (checked > 0 && timeLeft() < NEXT_FORM_MIN_MS) throw outOfTimeError();
      checked++;
      const issuesBefore = issues.length;

      const target = norm(STRIP_FORM_PREFIX ? form.replace(PREFIX_REGEX, '') : form);
      const matches = await lookupEvent(target);
      let ev = null;
      let backupNote = '';
      if (matches.length === 0) {
        ev = await backupMatch(form, eventCache.events);
        if (!ev) {
          note(form, 'no marketing event with this name');
          continue;
        }
        backupNote = `form "${form}" doesn't match the event name (matched by date and lead source)`;
      } else {
        const pick = pickEvent(matches, submittedAt);
        ev = pick.event || null;
        if (!ev) {
          ev = await backupMatch(form, matches);
          if (!ev) {
            note(form, `${matches.length} events with this name, can't tell which (${pick.reason})`);
            continue;
          }
          backupNote = `${matches.length} events with this name (picked by date and lead source)`;
        }
      }
      const eventId = String(ev.objectId);
      if (seenEvents.has(eventId)) { checked--; continue; } // two form names, same event
      seenEvents.add(eventId);
      const label = ev.eventName || form;
      // Shown in the notes but not counted as a problem. A name mismatch still matters for the
      // live flow, which matches by name only: rename the form or event to fix future runs.
      if (backupNote) note(label, backupNote, true);

      // --- Check 1: registration ---
      let states = new Set(participations.get(eventId)?.states || []);
      let registered = isRegistered(states);
      let checkFailed = false;
      if (!registered) {
        // Confirm with the per-event lookup the live flow uses before reporting or fixing
        try {
          const { data } = await http.get(
            `/marketing/v3/marketing-events/participations/${eventId}/breakdown`,
            { params: { contactIdentifier: contactId, limit: 100 } }
          );
          states = new Set([...states, ...(data.results || [])
            .map(r => r.properties?.attendanceState).filter(Boolean)]);
          registered = isRegistered(states);
        } catch (err) {
          logErr(`Participation lookup failed (${eventId}):`, err);
          rethrowIfFatal(err);
          checkFailed = true;
          note(label, `couldn't check registration (${errCode(err)})`);
        }
      }

      if (!registered && !checkFailed) {
        if (states.has('CANCELLED')) {
          note(label, 'registration cancelled'); // never re-registered automatically
        } else if (states.size > 0) {
          note(label, `not registered (state: ${[...states].join(', ')})`);
        } else {
          const entry = note(label, 'not registered');
          if (FIX_ISSUES) {
            try {
              await http.post(`/marketing/v3/marketing-events/${eventId}/attendance/register/create`, {
                inputs: [{ vid: Number(contactId), interactionDateTime: Date.now() }]
              });
              entry.fixed = true;
              registered = true;
            } catch (err) {
              logErr(`Registration failed (${eventId}):`, err);
              rethrowIfFatal(err);
              entry.issue += ` (fix failed: ${errCode(err)})`;
            }
          }
        }
      }

      // --- Check 2: company associated with the event ---
      if (CHECK_COMPANY && companyId && !companyEvents.has(eventId)) {
        const entry = note(label, `company ${companyId} not associated with the event`);
        if (FIX_ISSUES) {
          try {
            await http.put(
              `/crm/v4/objects/marketing_events/${eventId}/associations/default/companies/${companyId}`,
              {} // empty JSON body so axios sends Content-Type: application/json (avoids 415)
            );
            entry.fixed = true;
            companyEvents.add(eventId);
          } catch (err) {
            logErr(`Company association failed (${eventId}):`, err);
            rethrowIfFatal(err);
            entry.issue += ` (fix failed: ${errCode(err)})`;
          }
        }
      }

      // --- Check 3: lead source in events_registered (only if registered) ---
      if (registered) {
        const source = await sourceForEvent(ev, eventId);
        if (!source) {
          note(label, `event has no ${EVENT_SOURCE_PROP}, can't check ${REG_PROP}`);
        } else {
          const inAttended = attendedList.some(v => norm(v) === norm(source));
          noteMissing(label, source, inAttended ? ` (it's in ${ATT_PROP})` : '');
        }
      }

      if (!issues.slice(issuesBefore).some(i => !i.info)) okCount++;
    }

    // ======= Check 4: every Events Attended value must also be in Events Registered =======
    if (ATTENDED_MUST_BE_REGISTERED) {
      for (const value of attendedList) {
        const year = value.match(SOURCE_YEAR_REGEX)?.[1];
        if (year && Number(year) < sinceYear) continue;
        if (SKIP_WEBINARS && WEBINAR_VALUE_REGEX.test(value)) continue;
        noteMissing(`${ATT_PROP} value "${value}"`, value, ` (it's in ${ATT_PROP})`);
      }
    }

    // ============ 4. Fix events_registered in one update (fix mode) ============
    if (pendingSources.length) {
      // Re-read right before writing so a live registration in the meantime isn't overwritten
      const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
        params: { properties: REG_PROP }
      });
      const latest = data.properties?.[REG_PROP] || '';
      const values = latest.split(/\s*;\s*/).map(v => v.trim()).filter(Boolean);
      const have = new Set(values.map(norm));
      pendingSources.forEach(p => {
        if (!have.has(norm(p.value))) {
          values.push(p.value);
          have.add(norm(p.value));
        }
      });
      const newReg = values.join(';');
      try {
        if (newReg !== latest) {
          await http.patch(`/crm/v3/objects/contacts/${contactId}`, {
            properties: { [REG_PROP]: newReg }
          });
        }
        pendingSources.forEach(p => { p.entry.fixed = true; });
      } catch (err) {
        logErr('Contact update failed:', err);
        rethrowIfFatal(err);
        pendingSources.forEach(p => { p.entry.issue += ` (fix failed: ${errCode(err)})`; });
      }
    }
  } catch (err) {
    if (!err.outOfTime) throw err;
    return finish({
      result: 'incomplete',
      message: `ran out of time after checking ${checked} of ${totalForms} event forms; run the audit again for this contact`
    });
  }

  // Nothing to audit at all: no 2026+ event forms and nothing wrong with events_attended
  if (totalForms === 0 && !issues.some(i => !i.info)) return finish({ result: 'no_event_forms' });
  return finish();
};
