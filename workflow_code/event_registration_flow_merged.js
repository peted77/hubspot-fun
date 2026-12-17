// Event registration flow: one custom code action replacing step 1 + step 2.
//   Part 1 (was step 1): read the contact's form submissions.
//   Part 2 (was step 2): register the contact for the marketing event matching each
//     form submitted in the last hour, associate their company, and record the
//     event's lead source on the contact.
// Contacts in a BLOCK_SEGMENTS segment (vendors, Alchemy staff) are never registered:
// part 1 still runs, then status is "blocked" and nothing is written.
// No input fields needed. Outputs are step 1's and step 2's together, plus
// form_data_source and blocked_segment.

const axios = require('axios');

// Every form submitted inside this window is processed, so back-to-back
// submissions aren't missed when a run only sees the newest one.
const RECENT_WINDOW_MS = 60 * 60 * 1000;

// Internal name of the custom property on the marketing event
const EVENT_SOURCE_PROP = 'marketing_lead_source';

// false = form name must match event name exactly (case-insensitive)
// true  = strip a "YYYYMMDD [EVENT]: " prefix from the form name before matching
const STRIP_FORM_PREFIX = false;
const PREFIX_REGEX = /^\d{8}\s*\[EVENT\]:\s*/i;

// true = associate the contact's primary company to the marketing event
const ASSOCIATE_COMPANY = true;

// Events from before this year are ignored (status "skipped_old_event"): nothing is
// registered, associated or written. Judged by the form's "YYYYMMDD" prefix, the matched
// event's start date and its lead source's leading year ("2025-Event-..."), whichever exist.
// Keep the same as MIN_SOURCE_YEAR in post-event-attendee-update.js; raise it each January.
const MIN_EVENT_YEAR = 2026;
const FORM_DATE_REGEX = /^(\d{4})\d{4}/;
const SOURCE_YEAR_REGEX = /^(\d{4})-/;
const isOldYear = (year) => year != null && Number(year) < MIN_EVENT_YEAR;

// Split events_registered for duplicate checks: ";" plus the ", 20xx-" left by older
// integrations, so a value inside an old comma-separated entry isn't added a second time.
const splitValues = (v) => (v || '').split(/;|,\s*(?=\d{4}-)/).map(s => s.trim()).filter(Boolean);

// Contacts in these segments (list ID: name) are never registered for events.
// Keep this the same as BLOCK_SEGMENTS in event_registration_audit.js.
const BLOCK_SEGMENTS = {
  187: '[Block]: Vendors (Use)',
  72: '[Block]: Alchemy Emails'
};

// Time budget. HubSpot stops a custom code action at 20s with no useful output, so the
// script stops itself first and reports "out_of_time" instead.
const TIME_BUDGET_MS = 17000;     // leaves headroom for startup before main() runs
const REQUEST_TIMEOUT_MS = 6000;  // most any single request may take
const MIN_REQUEST_MS = 1000;      // don't start a request with less time than this left
const NEXT_FORM_MIN_MS = 5000;    // don't start another form with less time than this left
                                  // (keeps time for the final events_registered update)

// Event list cache. Lives outside main() so warm Lambda instances reuse it
// across executions; a cold start or an expired cache triggers a refresh.
const CACHE_TTL_MS = 10 * 60 * 1000;
// A form name not found in a fresh cache triggers a reload only if the cache is at
// least this old, so non-event forms (newsletter, contact us) don't reload every
// event on every run. A newly created/renamed event is picked up within a minute.
const MISS_REFRESH_MIN_MS = 60 * 1000;
let eventCache = { at: 0, events: [] };

// Allowed values of the contact's events_registered property, cached like the event list.
// options = null means it isn't a dropdown/checkbox property, so any value is allowed.
const REG_PROP = 'events_registered';
const OPTIONS_TTL_MS = 10 * 60 * 1000;
let optionsCache = { at: 0, options: null };

// Match a lead source to a property option by internal value, then by label (case-insensitive).
// Returns the option's internal value, or null if there's no such option.
const findOptionValue = (source) => {
  const s = norm(source);
  const o = optionsCache.options.find(opt => norm(opt.value) === s) ||
            optionsCache.options.find(opt => norm(opt.label) === s);
  return o ? o.value : null;
};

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
  const t = Date.parse(s || '');
  return Number.isNaN(t) ? null : t;
};

// Several events share the form's name (e.g. a recurring event). Pick one only when the
// choice is clear; otherwise return { reason } and the form gets "multiple_matches".
//   1. Ignore cancelled events. If exactly one is left, use it.
//   2. Keep events not completed and not yet ended (no dates = can't rule it out).
//      If exactly one is left, use it.
//   3. If they all have start dates and one starts strictly first, use it.
const pickEvent = (matches) => {
  if (matches.length === 1) return { event: matches[0] };

  const active = matches.filter(e => !e.eventCancelled);
  if (active.length === 1) return { event: active[0], why: 'only one not cancelled' };
  if (active.length === 0) return { reason: 'all cancelled' };

  const now = Date.now();
  const candidates = active.filter(e => {
    if (e.eventCompleted) return false;
    const end = toTime(e.endDateTime) ?? toTime(e.startDateTime);
    return end === null || end >= now;
  });
  if (candidates.length === 1) return { event: candidates[0], why: 'only one not completed or past' };
  if (candidates.length === 0) return { reason: 'all completed or past' };

  if (candidates.some(e => toTime(e.startDateTime) === null)) return { reason: 'upcoming events without a start date' };
  const sorted = [...candidates].sort((a, b) => toTime(a.startDateTime) - toTime(b.startDateTime));
  if (toTime(sorted[0].startDateTime) === toTime(sorted[1].startDateTime)) return { reason: 'upcoming events start at the same time' };
  return { event: sorted[0], why: 'starts soonest' };
};

const readSource = (props) => {
  const value = (props || []).find(p => p.name === EVENT_SOURCE_PROP)?.value;
  return value ? String(value).trim() : null;
};

// Form names in the account, cached. Only used by the v3 fallback in part 1.
let formsCache = { at: 0, names: [] };

// The "Recent Conversion" property stores "<page title>: <form name>" (or just the form
// name). Page titles and form names can both contain ": ", so instead of splitting the
// text, match it against the account's form names; the longest match wins.
const formNameFromConversion = (value, formNames) => {
  const v = norm(value);
  let best = null;
  for (const name of formNames) {
    const n = norm(name);
    if (n && (v === n || v.endsWith(': ' + n)) && (!best || n.length > norm(best).length)) best = name;
  }
  return best;
};

exports.main = async (event) => {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const timeLeft = () => deadline - Date.now();

  const contactId = event.object.objectId;

  const api = axios.create({
    baseURL: 'https://api.hubapi.com',
    headers: { Authorization: `Bearer ${process.env.HUBSPOTTOKEN}` }
  });

  // Every request goes through here: it refuses to start without enough time left, and
  // its timeout is capped at whatever time remains.
  const request = async (method, url, body, config = {}) => {
    const remaining = timeLeft();
    if (remaining < MIN_REQUEST_MS) throw outOfTimeError();
    const cfg = { ...config, timeout: Math.min(REQUEST_TIMEOUT_MS, remaining) };
    try {
      const res = await (body === undefined ? api[method](url, cfg) : api[method](url, body, cfg));
      return res;
    } catch (err) {
      // A request cut short by the time cap is out of time, not a network failure
      if (!err.response && timeLeft() < MIN_REQUEST_MS) throw outOfTimeError();
      throw err;
    }
  };
  const http = {
    get: (url, config) => request('get', url, undefined, config),
    post: (url, body) => request('post', url, body),
    put: (url, body) => request('put', url, body),
    patch: (url, body) => request('patch', url, body)
  };

  const logErr = (label, err) =>
    console.log(label, err.outOfTime ? 'out of time' : (err.response?.status || err.code),
      JSON.stringify(err.response?.data));

  let formOutputs = {}; // part 1's outputs, filled in below

  // Event outputs report every form that matched an event name (joined with ";" when
  // there are several). If none matched, they report the newest form's outcome.
  const finish = (results) => {
    results.forEach(r => console.log(
      `Form: ${r.form} | status: ${r.status} | event: ${r.eventId} | source: ${r.source} | assoc: ${r.assocStatus} ${r.companyId}`
    ));
    console.log(`Finished with ${Math.max(0, timeLeft())}ms of the ${TIME_BUDGET_MS}ms budget left`);
    const matched = results.filter(r => r.status !== 'no_event_match');
    const shown = matched.length ? matched : results.slice(0, 1);
    const join = (key) => shown.map(r => String(r[key] ?? '')).join(';');
    return {
      outputFields: {
        ...formOutputs,
        status: join('status'),
        event_id: join('eventId'),
        lead_source: join('source'),
        association_status: join('assocStatus'),
        company_id: join('companyId'),
        blocked_segment: blockedSegment
      }
    };
  };
  let blockedSegment = '';

  const newResult = (form) =>
    ({ form, status: '', eventId: '', source: '', assocStatus: 'skipped', companyId: '' });

  // ===================== Part 1: the contact's form submissions =====================
  // Each source returns { subs (oldest first), total, unique, source }.
  // subs: [{ name, formId, pageUrl, timestamp }]

  // Primary: legacy v1 contact profile, which lists every submission with form name and ID.
  const fromV1 = async () => {
    const { data } = await http.get(`/contacts/v1/contact/vid/${contactId}/profile`, {
      params: {
        formSubmissionMode: 'all',
        showListMemberships: false,
        propertyMode: 'value_only',
        property: 'email'
      }
    });
    const subs = (data['form-submissions'] || []).map(s => ({
      name: s.title || '',
      formId: s['form-id'] || '',
      pageUrl: s['page-url'] || '',
      timestamp: s.timestamp
    }));
    subs.sort((a, b) => a.timestamp - b.timestamp);
    return {
      subs,
      total: subs.length,
      unique: new Set(subs.map(s => s.name || s.formId)).size,
      source: 'v1'
    };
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
    console.log(`Forms cache refreshed: ${names.length} forms`);
    return names;
  };

  // Fallback if v1 stops working: the history of the "Recent Conversion" property has one
  // entry per submission. No form IDs or page URLs, and the counts come from HubSpot's
  // own count properties.
  const fromV3 = async () => {
    const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
      params: {
        properties: 'num_conversion_events,num_unique_conversion_events',
        propertiesWithHistory: 'recent_conversion_event_name'
      }
    });
    const history = data.propertiesWithHistory?.recent_conversion_event_name || [];
    let accountForms = [];
    try {
      accountForms = await loadFormNames();
    } catch (err) {
      logErr('Forms list failed, using conversion names as they are:', err);
      rethrowIfFatal(err);
    }
    const subs = history
      .map(h => {
        const name = formNameFromConversion(h.value, accountForms);
        if (!name) console.log(`No form name found in conversion "${h.value}", using it as it is`);
        return { name: name || (h.value || '').trim(), formId: '', pageUrl: '', timestamp: toTime(h.timestamp) };
      })
      .filter(s => s.timestamp !== null)
      .sort((a, b) => a.timestamp - b.timestamp);
    return {
      subs,
      total: Number(data.properties?.num_conversion_events) || subs.length,
      unique: Number(data.properties?.num_unique_conversion_events) || new Set(subs.map(s => s.name)).size,
      source: 'v3_property_history'
    };
  };

  let forms;
  try {
    try {
      forms = await fromV1();
    } catch (err) {
      if (err.outOfTime || isRetryable(err)) throw err;
      logErr('Legacy v1 contact lookup failed, falling back to v3 property history:', err);
      forms = await fromV3();
    }
  } catch (err) {
    logErr(`Form submission lookup failed (${contactId}):`, err);
    throw err; // fail the action (HubSpot retries 429/5xx) instead of reporting 0 submissions
  }

  const subs = forms.subs;
  const latest = subs[subs.length - 1];
  // The newest submission is always included, even if this run was delayed past the window
  const cutoff = Date.now() - RECENT_WINDOW_MS;
  const recent = subs.filter(s => s === latest || s.timestamp >= cutoff);
  recent.filter(s => !s.name).forEach(s =>
    console.log(`No name on form ${s.formId} for contact ${contactId}`)
  );
  // Newest first
  const formNames = [...new Set(recent.map(s => s.name.trim()).filter(Boolean).reverse())];

  formOutputs = {
    form_data_source: forms.source,
    form_submission_count: forms.total,
    unique_form_count: forms.unique,
    forms_submitted: [...new Set(subs.map(s => s.name || s.formId))].join('; '),
    form_ids_submitted: [...new Set(subs.map(s => s.formId).filter(Boolean))].join(';'),
    latest_form_name: latest?.name || '',
    latest_form_page_url: latest?.pageUrl || '',
    latest_form_timestamp: latest ? latest.timestamp : null,
    recent_form_names: JSON.stringify(formNames) // JSON array: form names can contain ; or ,
  };

  // ================== Part 2: register for the matching events ==================
  if (formNames.length === 0) {
    return finish([{ ...newResult(''), status: 'no_form_name' }]);
  }
  console.log('Forms to process (newest first):', JSON.stringify(formNames));

  // --- Block segments: vendors and staff are never registered ---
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
    // Fail safe: registering without knowing could register a vendor or staff member.
    // If every run shows this, the token is probably missing the crm.lists.read scope.
    return finish([{ ...newResult(formNames[0]), status: 'block_check_failed' }]);
  }
  if (blockedSegment) {
    console.log(`Contact is in ${blockedSegment}: not registering`);
    return finish([{ ...newResult(formNames[0]), status: 'blocked' }]);
  }

  // --- Event lookup (cached) ---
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

  const findMatches = (target) => eventCache.events.filter(e => norm(e.eventName) === target);

  const lookupEvent = async (target) => {
    if (Date.now() - eventCache.at >= CACHE_TTL_MS) await loadEvents();
    let matches = findMatches(target);
    // No match: the event may have been created/renamed since the last load.
    // Reload, but not more than once a minute.
    if (matches.length === 0 && Date.now() - eventCache.at >= MISS_REFRESH_MIN_MS) {
      await loadEvents();
      matches = findMatches(target);
    }
    return matches;
  };

  // --- Contact's primary company (looked up once, reused for every event) ---
  let primaryCompany; // { companyId } or { companyId: null }
  const getPrimaryCompany = async () => {
    if (primaryCompany) return primaryCompany;
    const { data } = await http.get(
      `/crm/v4/objects/contacts/${contactId}/associations/companies`,
      { params: { limit: 100 } }
    );
    const results = data.results || [];
    // Prefer the HubSpot-defined "Primary" label (typeId 1); fall back to first company
    const primary =
      results.find(r =>
        (r.associationTypes || []).some(t => t.category === 'HUBSPOT_DEFINED' && t.typeId === 1)
      ) || results[0];
    primaryCompany = { companyId: primary ? primary.toObjectId : null };
    return primaryCompany;
  };

  const results = [];
  const withSource = []; // results whose lead source goes into events_registered
  const seenEvents = new Set();

  // Handles one form name. Returns false to skip it entirely (event already handled this run).
  const processForm = async (r) => {
    // --- 0. Skip forms for events from before MIN_EVENT_YEAR ---
    if (isOldYear(r.form.match(FORM_DATE_REGEX)?.[1])) {
      r.status = 'skipped_old_event';
      return true;
    }

    // --- 1. Find marketing event by name ---
    const target = norm(STRIP_FORM_PREFIX ? r.form.replace(PREFIX_REGEX, '') : r.form);
    let matches;
    try {
      matches = await lookupEvent(target);
    } catch (err) {
      logErr('Event list failed:', err);
      throw err;
    }

    if (matches.length === 0) {
      r.status = 'no_event_match';
      return true;
    }
    const pick = pickEvent(matches);
    if (matches.length > 1) {
      console.log(`Duplicate event names for "${r.form}":`, matches.map(m =>
        `${m.objectId} (start ${m.startDateTime || 'none'}${m.eventCancelled ? ', cancelled' : ''}${m.eventCompleted ? ', completed' : ''})`
      ).join(', '));
      console.log(pick.event ? `Picked ${pick.event.objectId}: ${pick.why}` : `Not picking one: ${pick.reason}`);
    }
    if (!pick.event) {
      r.status = 'multiple_matches';
      return true;
    }

    const matched = pick.event;
    const eventId = matched.objectId;

    // Event from before MIN_EVENT_YEAR (by start date or lead source): don't register
    const startYear = toTime(matched.startDateTime) === null ? null : new Date(matched.startDateTime).getUTCFullYear();
    const listedSource = readSource(matched.customProperties);
    if (isOldYear(startYear) || isOldYear(listedSource?.match(SOURCE_YEAR_REGEX)?.[1])) {
      r.eventId = eventId;
      r.status = 'skipped_old_event';
      return true;
    }
    // Two form names (e.g. differing only in case) can point at the same event: handle it once
    if (seenEvents.has(eventId)) return false;
    seenEvents.add(eventId);
    r.eventId = eventId;

    // --- 2. Check existing registration (scoped to this event + contact) ---
    let alreadyRegistered = false;
    try {
      const { data } = await http.get(
        `/marketing/v3/marketing-events/participations/${eventId}/breakdown`,
        { params: { contactIdentifier: contactId, limit: 100 } }
      );
      alreadyRegistered = (data.results || []).some(rec =>
        ['REGISTERED', 'ATTENDED'].includes(rec.properties?.attendanceState)
      );
    } catch (err) {
      logErr('Participation lookup failed:', err);
      rethrowIfFatal(err);
      // Can't tell whether they're already registered: stop here rather than risk a duplicate
      r.status = 'participation_check_failed';
      return true;
    }

    // --- 3. Register contact ---
    if (!alreadyRegistered) {
      try {
        await http.post(`/marketing/v3/marketing-events/${eventId}/attendance/register/create`, {
          inputs: [{ vid: Number(contactId), interactionDateTime: Date.now() }]
        });
      } catch (err) {
        logErr('Registration failed:', err);
        rethrowIfFatal(err);
        r.status = 'register_failed';
        return true;
      }
    }
    const regStatus = alreadyRegistered ? 'already_registered' : 'registered';
    r.status = regStatus; // set now so running out of time later still shows the registration

    // --- 4. Associate contact's primary company to event (non-blocking) ---
    if (ASSOCIATE_COMPANY) {
      try {
        const { companyId } = await getPrimaryCompany();
        if (!companyId) {
          r.assocStatus = 'no_company';
        } else {
          r.companyId = companyId;
          await http.put(
            `/crm/v4/objects/marketing_events/${eventId}/associations/default/companies/${companyId}`,
            {} // empty JSON body so axios sends Content-Type: application/json (avoids 415)
          );
          r.assocStatus = 'associated';
        }
      } catch (err) {
        logErr('Company association failed:', err);
        rethrowIfFatal(err);
        r.assocStatus = `failed_${err.response?.status || 'unknown'}`;
      }
    }

    // --- 5. Get event lead source (from list payload if present, else fetch) ---
    let source = readSource(matched.customProperties);
    if (!source && !matched.customProperties) {
      try {
        const { data } = await http.get(`/marketing/v3/marketing-events/${eventId}`);
        source = readSource(data.customProperties);
      } catch (err) {
        logErr('Event lookup failed:', err);
        rethrowIfFatal(err);
      }
    }

    if (!source) {
      r.status = `${regStatus}_no_source`;
      return true;
    }
    r.source = source;
    withSource.push(r);
    return true;
  };

  let outOfTime = false;
  for (const [i, form] of formNames.entries()) {
    const r = newResult(form);

    // Out of time, or too little left to start another form: report the rest as not done
    if (outOfTime || (i > 0 && timeLeft() < NEXT_FORM_MIN_MS)) {
      outOfTime = true;
      r.status = 'out_of_time';
      results.push(r);
      continue;
    }

    try {
      if (await processForm(r)) results.push(r);
    } catch (err) {
      if (!err.outOfTime) throw err;
      outOfTime = true;
      // Keep what was done (e.g. "registered_out_of_time") so it's clear the registration happened
      r.status = r.status ? `${r.status}_out_of_time` : 'out_of_time';
      if (r.companyId && r.assocStatus === 'skipped') r.assocStatus = 'out_of_time';
      results.push(r);
    }
  }
  if (outOfTime) console.log('Ran out of time; forms marked out_of_time were not fully processed');

  // --- 6. Append lead sources to events_registered (dedupe, ; no space), one update ---
  if (withSource.length) {
    let toWrite = withSource;
    try {
      // 6a. Check each source is an allowed option, so a missing option gets a clear
      // "source_not_an_option" status instead of the whole update failing with a 400.
      try {
        const loadOptions = async () => {
          const { data } = await http.get(`/crm/v3/properties/contacts/${REG_PROP}`);
          optionsCache = {
            at: Date.now(),
            options: data.type === 'enumeration' ? (data.options || []) : null
          };
        };
        if (Date.now() - optionsCache.at >= OPTIONS_TTL_MS) await loadOptions();
        // A source not in a fresh cache may be a newly added option: reload, at most once a minute
        if (optionsCache.options && withSource.some(r => !findOptionValue(r.source)) &&
            Date.now() - optionsCache.at >= MISS_REFRESH_MIN_MS) {
          await loadOptions();
        }
        if (optionsCache.options) {
          toWrite = [];
          withSource.forEach(r => {
            const value = findOptionValue(r.source);
            if (value) {
              r.source = value; // write the option's internal value, even if the event used the label
              toWrite.push(r);
            } else {
              console.log(`Lead source "${r.source}" (event ${r.eventId}) is not an option on ${REG_PROP}`);
              r.status = `${r.status}_source_not_an_option`;
            }
          });
        }
      } catch (err) {
        logErr('Property options lookup failed:', err);
        rethrowIfFatal(err);
        console.log('Writing events_registered without the options check');
      }
      if (toWrite.length === 0) return finish(results);

      // Read the current value right before writing, so near-simultaneous submissions
      // don't overwrite each other.
      let currentReg;
      try {
        const { data } = await http.get(`/crm/v3/objects/contacts/${contactId}`, {
          params: { properties: 'events_registered' }
        });
        currentReg = data.properties?.events_registered || '';
      } catch (err) {
        logErr('Contact read failed, not updating events_registered:', err);
        rethrowIfFatal(err);
        // Writing without the current value would wipe the contact's existing events
        toWrite.forEach(r => { r.status = `${r.status}_update_failed`; });
        return finish(results);
      }

      // Keep the existing text as it is and append only sources not already in it
      // (case-insensitive, like the audit). normalize_event_separators.js tidies separators.
      const have = new Set(splitValues(currentReg).map(norm));
      const add = [];
      toWrite.forEach(r => {
        if (!have.has(norm(r.source))) { have.add(norm(r.source)); add.push(r.source); }
      });
      const base = currentReg.trim().replace(/;+$/, '');
      const newReg = add.length ? [base, ...add].filter(Boolean).join(';') : currentReg;

      if (newReg !== currentReg) {
        try {
          await http.patch(`/crm/v3/objects/contacts/${contactId}`, {
            properties: { events_registered: newReg }
          });
        } catch (err) {
          logErr('Contact update failed:', err);
          rethrowIfFatal(err);
          // e.g. 400 if the options check was skipped and a source isn't a valid option
          toWrite.forEach(r => { r.status = `${r.status}_update_failed`; });
        }
      }
    } catch (err) {
      if (!err.outOfTime) throw err;
      // Registered, but events_registered wasn't updated
      toWrite.forEach(r => {
        if (!r.status.endsWith('_out_of_time')) r.status = `${r.status}_update_out_of_time`;
      });
    }
  }

  return finish(results);
};
