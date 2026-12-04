/**
 * VNUK timetable to Google Calendar
 *
 * Cloud runtime: Google Apps Script
 * Time zone: Asia/Ho_Chi_Minh
 * Parser: HTML table structure plus Gemini structured JSON
 * Recommended model: gemini-3.5-flash-lite
 *
 * The timetable page is reached after login through:
 * Cá nhân -> Lịch học
 *
 * Important: university teaching ends after period 14 at 20:50. The VNUK grid
 * displays columns 15 and 16, but they are not valid teaching periods. Empty
 * columns 15 and 16 are accepted. An occupied column 15 or 16 stops the sync.
 *
 * Portal authority: a changed or damaged week is fetched twice. Calendar is
 * changed only when both portal responses contain the same timetable. Hidden
 * old portal rows are removed before parsing. A different managed class in the
 * same time frame is deleted before the current portal class is created.
 *
 * Login: the VNUK login form is fixed (POST /dang-nhap with username and
 * password). The login page is read only for its form and cookies. When VNUK
 * sends Google servers a page with no form, the script posts to the fixed
 * endpoint instead of stopping.
 */

const VNUK_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const VNUK_LOGIN_PATH = '/dang-nhap';
const VNUK_WEEK_PATH = '/sinhvien/lichhoc/load_tkb';
const SYNC_HANDLER = 'syncVnukCalendar';
const EVENT_ID_LABEL = 'VNUK_SYNC_ID:';
const LAST_TEACHING_PERIOD = 14;
const SYNC_SCHEMA_VERSION = 'v5-portal-authority';
const GEMINI_CACHE_VERSION = 'v1';
const GEMINI_CACHE_PREFIX = 'VNUK_GEMINI_CACHE_';
const GEMINI_USAGE_DATE_PROPERTY = 'VNUK_GEMINI_USAGE_DATE';
const GEMINI_USAGE_COUNT_PROPERTY = 'VNUK_GEMINI_USAGE_COUNT';

const PERIOD_TIMES = Object.freeze({
  1:  { start: '07:00', end: '07:50' },
  2:  { start: '07:50', end: '08:40' },
  3:  { start: '08:50', end: '09:40' },
  4:  { start: '09:50', end: '10:40' },
  5:  { start: '10:40', end: '11:30' },
  6:  { start: '11:40', end: '12:30' },
  7:  { start: '13:30', end: '14:20' },
  8:  { start: '14:20', end: '15:10' },
  9:  { start: '15:20', end: '16:10' },
  10: { start: '16:20', end: '17:10' },
  11: { start: '17:10', end: '18:00' },
  12: { start: '18:10', end: '19:00' },
  13: { start: '19:10', end: '20:00' },
  14: { start: '20:00', end: '20:50' }
});

const BREAK_TIMES = Object.freeze({
  2:  { start: '08:40', end: '08:50', name: '10 minute break' },
  3:  { start: '09:40', end: '09:50', name: '10 minute break' },
  5:  { start: '11:30', end: '11:40', name: '10 minute break' },
  6:  { start: '12:30', end: '13:30', name: '1 hour lunch break' },
  8:  { start: '15:10', end: '15:20', name: '10 minute break' },
  9:  { start: '16:10', end: '16:20', name: '10 minute break' },
  11: { start: '18:00', end: '18:10', name: '10 minute break' },
  12: { start: '19:00', end: '19:10', name: '10 minute break' }
});

/**
 * Main job. Run this manually in dry run mode first. A time trigger calls the
 * same function every 6 hours after installSixHourTrigger() is run once.
 */
function syncVnukCalendar() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    console.log('Another VNUK sync is already running.');
    return;
  }

  try {
    const config = getConfig_();
    validateConfig_(config);
    const geminiBudget = createGeminiBudget_(config);

    const session = loginToVnuk_(config);
    const scheduleUrl = config.scheduleUrl || findScheduleUrl_(session.html, session.url);
    const scheduleResponse = fetchWithSession_(scheduleUrl, { method: 'get' }, session);
    const scheduleHtml = scheduleResponse.getContentText();
    const control = extractWeekControl_(scheduleHtml, scheduleUrl);
    const weeks = selectWeeksToSync_(control.options, config.futureWeeks);

    if (!weeks.length) {
      throw new Error('No current or future week options were found on Cá nhân -> Lịch học.');
    }

    let changedWeeks = 0;
    let parsedClasses = 0;
    let deferredWeeks = 0;
    let removedDuplicates = 0;

    weeks.forEach(function(week) {
      const weekHtml = fetchWeekPage_(control, week, session);
      let tableHtml = extractScheduleTable_(weekHtml);
      let weekHash = buildWeekHash_(tableHtml);
      const hashProperty = 'VNUK_WEEK_HASH_' + sha256Hex_(week.value).slice(0, 24);
      const oldHash = PropertiesService.getScriptProperties().getProperty(hashProperty);
      let scrapedClasses = extractClassesFromTable_(tableHtml, week);
      const expectedCount = countUniqueRawTimeFrames_(scrapedClasses);
      const calendarNeedsRepair = managedWeekNeedsRepair_(week, weekHash, expectedCount, config);

      if (oldHash === weekHash && !calendarNeedsRepair) {
        console.log('Unchanged week: ' + week.label);
        return;
      }

      if (calendarNeedsRepair) {
        console.log('Calendar repair is required for ' + week.label + '. Rechecking the portal before making changes.');
      }

      tableHtml = confirmWeekTable_(control, week, session, tableHtml);
      weekHash = buildWeekHash_(tableHtml);
      scrapedClasses = extractClassesFromTable_(tableHtml, week);
      const enrichment = enrichClassesWithGemini_(scrapedClasses, config, geminiBudget);
      if (enrichment.deferred) {
        deferredWeeks += 1;
        console.log(
          'Deferred ' + week.label +
          ' because its new class text needs Gemini and ' + enrichment.reason + '. The next run will retry it.'
        );
        return;
      }

      const reconciledClasses = reconcilePortalTimeFrames_(enrichment.classes);
      const classes = validateAndPrepareClasses_(reconciledClasses, week);
      const syncResult = syncWeekToCalendar_(classes, week, weekHash, config);
      removedDuplicates += Number(syncResult.duplicatesRemoved || 0);

      if (!config.dryRun && syncResult.missingCount === 0) {
        PropertiesService.getScriptProperties().setProperty(hashProperty, weekHash);
      }

      changedWeeks += 1;
      parsedClasses += classes.length;
      console.log((config.dryRun ? 'Previewed' : 'Synced') + ' ' + week.label + ': ' + classes.length + ' classes');
    });

    console.log(
      'Finished. Changed weeks: ' + changedWeeks +
      '. Parsed classes: ' + parsedClasses +
      '. Deferred weeks: ' + deferredWeeks +
      '. Gemini requests this run: ' + geminiBudget.callsThisRun +
      '. Duplicate managed events removed: ' + removedDuplicates + '.'
    );
  } catch (error) {
    notifyError_(error);
    throw error;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Tests login and timetable discovery without sending anything to Gemini or
 * changing Google Calendar.
 */
function testVnukConnection() {
  const config = getConfig_();
  validateConfig_(config, true);
  const session = loginToVnuk_(config);
  const scheduleUrl = config.scheduleUrl || findScheduleUrl_(session.html, session.url);
  const response = fetchWithSession_(scheduleUrl, { method: 'get' }, session);
  const control = extractWeekControl_(response.getContentText(), scheduleUrl);
  const labels = control.options.map(function(item) { return item.label; });
  console.log('Lịch học URL: ' + scheduleUrl);
  console.log('Week request URL: ' + resolveUrl_(scheduleUrl, VNUK_WEEK_PATH));
  console.log('Week payload field: id');
  console.log('Weeks found: ' + labels.join(' | '));

  control.options.slice(0, 4).forEach(function(week) {
    const html = fetchWeekPage_(control, week, session);
    const table = extractScheduleTable_(html);
    const classes = extractClassesFromTable_(table, week);
    console.log(week.label + ': verified automatically, ' + classes.length + ' classes');
  });
}

/** Creates a private calendar and prints its ID. Run once if needed. */
function createVnukCalendar() {
  const calendar = CalendarApp.createCalendar('VNUK Timetable', {
    summary: 'Automatically synchronized from the VNUK student portal',
    timeZone: VNUK_TIME_ZONE
  });
  console.log('CALENDAR_ID=' + calendar.getId());
}

/** Installs one cloud trigger that runs this script every 6 hours. */
function installSixHourTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction() === SYNC_HANDLER) {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger(SYNC_HANDLER)
    .timeBased()
    .everyHours(6)
    .create();

  console.log('Installed one trigger for ' + SYNC_HANDLER + ' every 6 hours.');
}

/** Deletes only the trigger created for this sync job. */
function removeVnukTriggers() {
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction() === SYNC_HANDLER) {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}

function getConfig_() {
  const p = PropertiesService.getScriptProperties();
  return {
    loginUrl: requiredProperty_(p, 'VNUK_LOGIN_URL'),
    username: requiredProperty_(p, 'VNUK_USERNAME'),
    password: requiredProperty_(p, 'VNUK_PASSWORD'),
    usernameField: p.getProperty('VNUK_USERNAME_FIELD') || '',
    passwordField: p.getProperty('VNUK_PASSWORD_FIELD') || '',
    scheduleUrl: p.getProperty('VNUK_SCHEDULE_URL') || '',
    calendarId: p.getProperty('CALENDAR_ID') || '',
    geminiApiKey: p.getProperty('GEMINI_API_KEY') || '',
    geminiModel: p.getProperty('GEMINI_MODEL') || 'gemini-3.5-flash-lite',
    geminiMaxCallsPerRun: Number(p.getProperty('GEMINI_MAX_CALLS_PER_RUN') || 1),
    geminiDailyRequestBudget: Number(p.getProperty('GEMINI_DAILY_REQUEST_BUDGET') || 4),
    futureWeeks: Number(p.getProperty('FUTURE_WEEKS') || 30),
    dryRun: parseBoolean_(p.getProperty('DRY_RUN'), true),
    alertEmail: p.getProperty('ALERT_EMAIL') || ''
  };
}

function validateConfig_(config, connectionOnly) {
  if (!/^https?:\/\//i.test(config.loginUrl)) {
    throw new Error('VNUK_LOGIN_URL must be a complete http or https URL.');
  }
  if (!connectionOnly && !config.geminiApiKey) {
    throw new Error('GEMINI_API_KEY is missing from Script Properties.');
  }
  if (!connectionOnly && !config.dryRun && !config.calendarId) {
    throw new Error('CALENDAR_ID is required when DRY_RUN is false.');
  }
  if (!Number.isFinite(config.futureWeeks) || config.futureWeeks < 1 || config.futureWeeks > 60) {
    throw new Error('FUTURE_WEEKS must be a number from 1 to 60.');
  }
  if (!Number.isSafeInteger(config.geminiMaxCallsPerRun) || config.geminiMaxCallsPerRun < 1 || config.geminiMaxCallsPerRun > 5) {
    throw new Error('GEMINI_MAX_CALLS_PER_RUN must be a whole number from 1 to 5.');
  }
  if (!Number.isSafeInteger(config.geminiDailyRequestBudget) || config.geminiDailyRequestBudget < 1 || config.geminiDailyRequestBudget > 50) {
    throw new Error('GEMINI_DAILY_REQUEST_BUDGET must be a whole number from 1 to 50.');
  }
}

function requiredProperty_(properties, name) {
  const value = properties.getProperty(name);
  if (!value) {
    throw new Error(name + ' is missing from Script Properties.');
  }
  return value;
}

function parseBoolean_(value, fallback) {
  if (value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

function loginToVnuk_(config) {
  const session = { cookie: '', html: '', url: config.loginUrl };
  let loginHtml = '';

  // The login page is only read for its form and cookies. VNUK sometimes sends Google
  // servers a short page with no form, so a missing form no longer stops the login.
  try {
    loginHtml = fetchWithSession_(config.loginUrl, { method: 'get' }, session).getContentText();
  } catch (error) {
    console.log('The VNUK login page could not be read (' + String(error.message || error) + '). Trying the fixed login endpoint.');
  }

  const form = extractLoginForm_(loginHtml, session.url);
  const action = form ? form.action : resolveUrl_(config.loginUrl, VNUK_LOGIN_PATH);
  const payload = form ? Object.assign({}, form.fields) : {};
  const token = payload.token || readCookie_(session.cookie, 'token');

  if (!form) {
    console.log(
      'No login form was found on ' + session.url + ' (' + describePage_(loginHtml) +
      '). Posting directly to the fixed VNUK login endpoint ' + action + '.'
    );
  }
  if (token) payload.token = token;
  payload[config.usernameField || (form && form.usernameField) || 'username'] = config.username;
  payload[config.passwordField || (form && form.passwordField) || 'password'] = config.password;

  const response = fetchWithSession_(action, {
    method: 'post',
    payload: payload,
    headers: { Referer: resolveUrl_(config.loginUrl, VNUK_LOGIN_PATH) }
  }, session);
  session.html = response.getContentText();

  // Every logged-in VNUK page has the Cá nhân -> Lịch học menu. Anonymous pages never do.
  const hasPasswordInput = /<input\b[^>]*type\s*=\s*["']?password/i.test(session.html);
  if (/Lịch\s*học/i.test(htmlToText_(session.html)) || (config.scheduleUrl && !hasPasswordInput && session.html.length > 500)) {
    return session;
  }

  const portalMessage = htmlToText_((session.html.match(/<p\b[^>]*class\s*=\s*["'][^"']*\berror\b[^"']*["'][^>]*>[\s\S]*?<\/p>/i) || [''])[0]);
  if (portalMessage) {
    throw new Error('VNUK rejected the login: "' + portalMessage + '" Check VNUK_USERNAME and VNUK_PASSWORD.');
  }
  if (hasPasswordInput) {
    throw new Error('VNUK showed the login page again after the login request. Check VNUK_USERNAME, VNUK_PASSWORD, and the optional field name properties.');
  }
  throw new Error(
    'VNUK did not return a logged-in page. Last response: ' + session.url + ' | ' + describePage_(session.html) +
    '. If this repeats on every run, VNUK is blocking requests from Google servers. Open the portal in a browser to confirm it is online.'
  );
}

function extractLoginForm_(html, baseUrl) {
  const forms = String(html || '').match(/<form\b[\s\S]*?<\/form>/gi) || [];
  const formHtml = forms.find(function(item) {
    return /<input\b[^>]*type\s*=\s*["']?password/i.test(item);
  });

  if (!formHtml) return null;

  const openTag = (formHtml.match(/<form\b[^>]*>/i) || [''])[0];
  const action = resolveUrl_(baseUrl, readAttribute_(openTag, 'action') || baseUrl);
  const method = (readAttribute_(openTag, 'method') || 'post').toLowerCase();
  const fields = {};
  let usernameField = '';
  let passwordField = '';
  let firstTextField = '';

  (formHtml.match(/<input\b[^>]*>/gi) || []).forEach(function(tag) {
    const name = readAttribute_(tag, 'name');
    if (!name) return;
    const type = (readAttribute_(tag, 'type') || 'text').toLowerCase();
    fields[name] = readAttribute_(tag, 'value') || '';
    if (type === 'password') passwordField = name;
    if (!firstTextField && (type === 'text' || type === 'email')) firstTextField = name;
    if (!usernameField && (type === 'text' || type === 'email') && /user|login|name|ma|sv|email/i.test(name)) {
      usernameField = name;
    }
  });

  if (!usernameField) {
    usernameField = firstTextField;
  }

  return { action: action, method: method, fields: fields, usernameField: usernameField, passwordField: passwordField };
}

function findScheduleUrl_(html, baseUrl) {
  const anchors = html.match(/<a\b[\s\S]*?<\/a>/gi) || [];
  for (let i = 0; i < anchors.length; i += 1) {
    const text = htmlToText_(anchors[i]);
    if (/lịch\s*học/i.test(text)) {
      const href = readAttribute_(anchors[i], 'href');
      if (href && !/^javascript:/i.test(href)) return resolveUrl_(baseUrl, href);
    }
  }
  throw new Error('Could not find the Lịch học link after VNUK login.');
}

function extractWeekControl_(html, pageUrl) {
  const selects = html.match(/<select\b[\s\S]*?<\/select>/gi) || [];
  const selectHtml = selects.find(function(item) {
    return /Tuần\s*\d+/i.test(htmlToText_(item)) && /\d{1,2}[\/-]\d{1,2}[\/-]\d{4}/.test(htmlToText_(item));
  }) || '';

  if (!selectHtml) {
    throw new Error('Could not find the week dropdown on the Lịch học page.');
  }

  const selectTag = (selectHtml.match(/<select\b[^>]*>/i) || [''])[0];
  const selectId = readAttribute_(selectTag, 'id');

  if (selectId !== 'week') {
    throw new Error('The expected VNUK week dropdown with id="week" was not found.');
  }

  const options = (selectHtml.match(/<option\b[\s\S]*?<\/option>/gi) || []).map(function(optionTag) {
    const label = htmlToText_(optionTag);
    const range = parseWeekRange_(label);
    return {
      value: readAttribute_(optionTag, 'value') || label,
      label: label,
      startDate: range.startDate,
      endDate: range.endDate,
      selected: /\sselected(?:\s|=|>)/i.test(optionTag)
    };
  }).filter(function(item) {
    return item.startDate && item.endDate;
  });

  if (!options.length) throw new Error('The VNUK week dropdown contains no dated weeks.');

  return {
    pageUrl: pageUrl,
    originalHtml: html,
    options: options
  };
}

function parseWeekRange_(label) {
  const dates = label.match(/\d{1,2}[\/-]\d{1,2}[\/-]\d{4}/g) || [];
  return {
    startDate: dates[0] ? parseVietnameseDate_(dates[0]) : null,
    endDate: dates[1] ? parseVietnameseDate_(dates[1]) : null
  };
}

function parseVietnameseDate_(text) {
  const parts = text.split(/[\/-]/).map(Number);
  if (parts.length !== 3) return null;
  const value = new Date(parts[2], parts[1] - 1, parts[0], 0, 0, 0, 0);
  return Number.isNaN(value.getTime()) ? null : value;
}

function selectWeeksToSync_(options, futureWeeks) {
  const today = startOfDay_(new Date());
  const limit = new Date(today.getTime());
  limit.setDate(limit.getDate() + futureWeeks * 7);
  return options.filter(function(item) {
    return item.endDate >= today && item.startDate <= limit;
  });
}

function fetchWeekPage_(control, week, session) {
  if (weekPageMatches_(control.originalHtml, week)) {
    return control.originalHtml;
  }

  const requestUrl = resolveUrl_(control.pageUrl, VNUK_WEEK_PATH);
  const response = fetchWithSession_(requestUrl, {
    method: 'post',
    contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
    payload: { id: week.value },
    headers: {
      Referer: control.pageUrl,
      'X-Requested-With': 'XMLHttpRequest'
    }
  }, session);
  const html = response.getContentText();

  if (weekPageMatches_(html, week)) return html;

  const requestedStart = parseRequestedWeekStart_(week);
  const requestedStartText = requestedStart
    ? Utilities.formatDate(requestedStart, VNUK_TIME_ZONE, 'dd/MM/yyyy')
    : String(week.value);
  let returnedRange = 'an unrecognized set of timetable dates';
  try {
    const actual = extractTimetableDateRange_(extractScheduleTable_(html));
    returnedRange =
      Utilities.formatDate(actual.startDate, VNUK_TIME_ZONE, 'dd/MM/yyyy') +
      ' through ' +
      Utilities.formatDate(actual.endDate, VNUK_TIME_ZONE, 'dd/MM/yyyy');
  } catch (error) {
    returnedRange += ' (' + String(error.message || error) + ')';
  }
  throw new Error(
    'The VNUK timetable endpoint returned ' + returnedRange +
    ', but the exact option value ' + week.value +
    ' requests a timetable starting on ' + requestedStartText + '.'
  );
}

function weekPageMatches_(html, week) {
  let table;
  let actual;
  try {
    table = extractScheduleTable_(html);
    actual = extractTimetableDateRange_(table);
  } catch (error) {
    return false;
  }

  const requestedStart = parseRequestedWeekStart_(week);
  if (!requestedStart) return false;

  const labelStart = startOfDay_(week.startDate);
  const labelEnd = startOfDay_(week.endDate);
  const actualStart = startOfDay_(actual.startDate);
  const actualEnd = startOfDay_(actual.endDate);

  if (actualStart.getTime() !== startOfDay_(requestedStart).getTime()) return false;

  if (
    actualStart.getTime() !== labelStart.getTime() ||
    actualEnd.getTime() !== labelEnd.getTime()
  ) {
    console.log(
      'VNUK label mismatch for ' + week.label + '. The returned timetable uses ' +
      Utilities.formatDate(actualStart, VNUK_TIME_ZONE, 'dd/MM/yyyy') +
      ' through ' +
      Utilities.formatDate(actualEnd, VNUK_TIME_ZONE, 'dd/MM/yyyy') +
      '. These seven scraped dates were used.'
    );
  }

  week.startDate = actualStart;
  week.endDate = actualEnd;
  return true;
}

function parseRequestedWeekStart_(week) {
  const parts = String(week.value || '').split('|');
  const rawDate = parts[parts.length - 1].trim();
  return parseIsoDate_(rawDate) || parseVietnameseDate_(rawDate);
}

function extractTimetableDateRange_(tableHtml) {
  const rows = tableHtml.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
  const datesByKey = {};

  rows.forEach(function(rowHtml) {
    const cells = rowHtml.match(/<(?:td|th)\b[\s\S]*?<\/(?:td|th)>/gi) || [];
    for (let i = 0; i < cells.length; i += 1) {
      const match = htmlToText_(cells[i]).match(/\b\d{1,2}[\/-]\d{1,2}[\/-]\d{4}\b/);
      if (!match) continue;
      const date = parseVietnameseDate_(match[0]);
      if (date) {
        const key = Utilities.formatDate(date, VNUK_TIME_ZONE, 'yyyy-MM-dd');
        datesByKey[key] = startOfDay_(date);
      }
      break;
    }
  });

  const dates = Object.keys(datesByKey).map(function(key) {
    return datesByKey[key];
  }).sort(function(left, right) {
    return left.getTime() - right.getTime();
  });

  if (dates.length !== 7) {
    throw new Error(
      'The returned timetable contains ' + dates.length +
      ' unique day rows instead of 7.'
    );
  }

  for (let i = 1; i < dates.length; i += 1) {
    const expected = new Date(dates[i - 1].getTime());
    expected.setDate(expected.getDate() + 1);
    if (dates[i].getTime() !== expected.getTime()) {
      throw new Error('The returned timetable day rows are not seven consecutive dates.');
    }
  }

  return {
    startDate: dates[0],
    endDate: dates[dates.length - 1]
  };
}

function extractScheduleTable_(html) {
  const tables = html.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  const table = tables.find(function(item) {
    const text = htmlToText_(item);
    return /Tiết\s*1\b/i.test(text) && /Tiết\s*16\b/i.test(text) && /Thứ\s*2/i.test(text);
  });

  if (!table) {
    throw new Error('The period 1 through 16 timetable grid was not found. The VNUK session may have expired.');
  }

  return sanitizeScheduleHtml_(table);
}

function sanitizeScheduleHtml_(html) {
  return removeHiddenScheduleElements_(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*(["'])[\s\S]*?\1/gi, '')
    .replace(/\s(?:id|class|style)\s*=\s*(["'])[\s\S]*?\1/gi, '')
    .trim();
}

function removeHiddenScheduleElements_(html) {
  let output = String(html || '');
  const patterns = [
    /<(tbody|tr|div)\b[^>]*\shidden(?:\s|=|>)[^>]*>[\s\S]*?<\/\1>/gi,
    /<(tbody|tr|div)\b[^>]*aria-hidden\s*=\s*["']?true["']?[^>]*>[\s\S]*?<\/\1>/gi,
    /<(tbody|tr|div)\b[^>]*style\s*=\s*(["'])[^"']*display\s*:\s*none[^"']*\2[^>]*>[\s\S]*?<\/\1>/gi,
    /<(tbody|tr|div)\b[^>]*class\s*=\s*(["'])[^"']*(?:\bd-none\b|\bhidden\b|\bhide\b|\binvisible\b)[^"']*\2[^>]*>[\s\S]*?<\/\1>/gi
  ];

  patterns.forEach(function(pattern) {
    let previous = '';
    while (previous !== output) {
      previous = output;
      output = output.replace(pattern, '');
    }
  });
  return output;
}

function normalizeHtmlForHash_(html) {
  return html.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();
}

function buildWeekHash_(tableHtml) {
  return sha256Hex_(SYNC_SCHEMA_VERSION + '|' + normalizeHtmlForHash_(tableHtml));
}

function confirmWeekTable_(control, week, session, firstTableHtml) {
  const secondHtml = fetchWeekPage_(control, week, session);
  const secondTableHtml = extractScheduleTable_(secondHtml);
  if (buildWeekHash_(firstTableHtml) !== buildWeekHash_(secondTableHtml)) {
    throw new Error(
      'The VNUK timetable changed while ' + week.label +
      ' was being checked. No calendar changes were made. The next run will check it again.'
    );
  }
  console.log('Confirmed the current portal timetable twice for ' + week.label + '.');
  return secondTableHtml;
}

function countUniqueRawTimeFrames_(items) {
  const unique = {};
  items.forEach(function(item) {
    unique[item.date + '|' + Number(item.startPeriod) + '|' + Number(item.endPeriod)] = true;
  });
  return Object.keys(unique).length;
}

function extractClassesFromTable_(tableHtml, week) {
  const rows = tableHtml.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
  const classes = [];

  rows.forEach(function(rowHtml) {
    const cells = rowHtml.match(/<(?:td|th)\b[\s\S]*?<\/(?:td|th)>/gi) || [];
    let dateCellIndex = -1;
    let date = null;

    for (let i = 0; i < cells.length; i += 1) {
      const dateMatch = htmlToText_(cells[i]).match(/\b\d{1,2}[\/-]\d{1,2}[\/-]\d{4}\b/);
      if (dateMatch) {
        dateCellIndex = i;
        date = parseVietnameseDate_(dateMatch[0]);
        break;
      }
    }

    if (dateCellIndex < 0 || !date) return;
    if (date < week.startDate || date > endOfDay_(week.endDate)) {
      throw new Error('The timetable row date is outside the selected week: ' + htmlToText_(cells[dateCellIndex]));
    }

    let period = 1;
    for (let cellIndex = dateCellIndex + 1; cellIndex < cells.length; cellIndex += 1) {
      const cell = cells[cellIndex];
      const colspan = Math.max(1, Number(readAttribute_(cell, 'colspan') || 1));
      const sourceText = htmlToText_(cell);
      const startPeriod = period;
      const endPeriod = period + colspan - 1;

      if (sourceText && !/^\s*(?:&nbsp;)?\s*$/i.test(sourceText)) {
        if (startPeriod < 1 || endPeriod > 16) {
          throw new Error('A timetable cell extends outside periods 1 through 16: ' + sourceText);
        }
        if (startPeriod > LAST_TEACHING_PERIOD || endPeriod > LAST_TEACHING_PERIOD) {
          throw new Error(
            'VNUK returned a class in period ' + startPeriod + ' to ' + endPeriod +
            '. Teaching ends after period 14 at 20:50, so no calendar changes were made.'
          );
        }
        classes.push({
          sourceIndex: classes.length,
          sourceText: sourceText,
          date: Utilities.formatDate(date, VNUK_TIME_ZONE, 'yyyy-MM-dd'),
          startPeriod: startPeriod,
          endPeriod: endPeriod
        });
      }

      period += colspan;
    }

    const representedPeriods = period - 1;
    if (representedPeriods > 16) {
      throw new Error(
        'The timetable row for ' + Utilities.formatDate(date, VNUK_TIME_ZONE, 'dd/MM/yyyy') +
        ' extends beyond the 16 columns shown by VNUK.'
      );
    }

    if (representedPeriods < 16) {
      console.log(
        'VNUK omitted ' + (16 - representedPeriods) + ' empty trailing period columns for ' +
        Utilities.formatDate(date, VNUK_TIME_ZONE, 'dd/MM/yyyy') +
        '. They were treated as empty.'
      );
    }
  });

  return classes;
}

function createGeminiBudget_(config) {
  const properties = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), VNUK_TIME_ZONE, 'yyyy-MM-dd');
  const savedDate = properties.getProperty(GEMINI_USAGE_DATE_PROPERTY);
  let usedToday = savedDate === today
    ? Number(properties.getProperty(GEMINI_USAGE_COUNT_PROPERTY) || 0)
    : 0;

  if (!Number.isSafeInteger(usedToday) || usedToday < 0) usedToday = 0;

  if (savedDate !== today) {
    properties.setProperty(GEMINI_USAGE_DATE_PROPERTY, today);
    properties.setProperty(GEMINI_USAGE_COUNT_PROPERTY, '0');
  }

  return {
    properties: properties,
    usedToday: usedToday,
    callsThisRun: 0,
    maxCallsPerRun: config.geminiMaxCallsPerRun,
    dailyLimit: config.geminiDailyRequestBudget
  };
}

function reserveGeminiRequest_(budget) {
  if (budget.callsThisRun >= budget.maxCallsPerRun) return false;
  if (budget.usedToday >= budget.dailyLimit) return false;

  budget.callsThisRun += 1;
  budget.usedToday += 1;
  budget.properties.setProperty(GEMINI_USAGE_COUNT_PROPERTY, String(budget.usedToday));
  return true;
}

function geminiCacheKey_(sourceText, config) {
  const normalized = normalizeGeminiSourceText_(sourceText);
  return GEMINI_CACHE_PREFIX + sha256Hex_(
    GEMINI_CACHE_VERSION + '|' + config.geminiModel + '|' + normalized
  ).slice(0, 40);
}

function normalizeGeminiSourceText_(sourceText) {
  return String(sourceText || '').replace(/\s+/g, ' ').trim();
}

function readGeminiCache_(properties, key) {
  const saved = properties.getProperty(key);
  if (!saved) return null;

  try {
    const item = JSON.parse(saved);
    if (!item || !item.courseName || !['scheduled', 'cancelled', 'moved'].includes(item.status)) {
      throw new Error('Invalid cached class metadata.');
    }
    return item;
  } catch (error) {
    properties.deleteProperty(key);
    return null;
  }
}

function enrichClassesWithGemini_(scrapedClasses, config, budget) {
  if (!scrapedClasses.length) return { deferred: false, classes: [] };

  const properties = PropertiesService.getScriptProperties();
  const metadataByText = {};
  const pendingByText = {};

  scrapedClasses.forEach(function(item) {
    const normalizedText = normalizeGeminiSourceText_(item.sourceText);
    const cacheKey = geminiCacheKey_(normalizedText, config);
    const cached = readGeminiCache_(properties, cacheKey);

    if (cached) {
      metadataByText[normalizedText] = cached;
    } else if (!pendingByText[normalizedText]) {
      pendingByText[normalizedText] = {
        sourceIndex: Object.keys(pendingByText).length,
        sourceText: normalizedText,
        cacheKey: cacheKey
      };
    }
  });

  const pendingItems = Object.keys(pendingByText).map(function(text) {
    return pendingByText[text];
  });

  if (pendingItems.length) {
    if (!reserveGeminiRequest_(budget)) {
      return { deferred: true, reason: 'the Gemini request budget is used', classes: [] };
    }

    const freshMetadata = requestGeminiMetadata_(pendingItems, config);
    if (!freshMetadata) {
      return { deferred: true, reason: 'Gemini is temporarily unavailable', classes: [] };
    }
    freshMetadata.forEach(function(item) {
      const pending = pendingItems[item.sourceIndex];
      const cachedItem = {
        courseName: String(item.courseName || '').trim(),
        courseCode: String(item.courseCode || '').trim(),
        classCode: String(item.classCode || '').trim(),
        room: String(item.room || '').trim(),
        lecturer: String(item.lecturer || '').trim(),
        status: item.status,
        confidence: Number(item.confidence)
      };
      metadataByText[pending.sourceText] = cachedItem;
      properties.setProperty(pending.cacheKey, JSON.stringify(cachedItem));
    });
  }

  return {
    deferred: false,
    classes: scrapedClasses.map(function(scraped) {
      const item = metadataByText[normalizeGeminiSourceText_(scraped.sourceText)];
      if (!item) throw new Error('Gemini metadata is missing for a scraped class.');
      return Object.assign({}, scraped, item);
    })
  };
}

function requestGeminiMetadata_(pendingItems, config) {
  const schema = {
    type: 'object',
    properties: {
      classes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sourceIndex: { type: 'integer' },
            courseName: { type: 'string' },
            courseCode: { type: 'string' },
            classCode: { type: 'string' },
            room: { type: 'string' },
            lecturer: { type: 'string' },
            status: { type: 'string', enum: ['scheduled', 'cancelled', 'moved'] },
            confidence: { type: 'number' }
          },
          required: ['sourceIndex', 'courseName', 'courseCode', 'classCode', 'room', 'lecturer', 'status', 'confidence']
        }
      }
    },
    required: ['classes']
  };

  const prompt = [
    'Clean the text of these classes scraped from the VNUK timetable.',
    'Return exactly one result for every sourceIndex.',
    'Copy every sourceIndex exactly.',
    'Do not add or remove classes.',
    'Do not decide dates or period numbers. Those values were read directly from the HTML table.',
    'Text in final parentheses is normally the class group, such as (1) or (2).',
    'Text after Phòng: is the room.',
    'Use an empty string when courseCode, classCode, room, or lecturer is absent.',
    'Set status to cancelled only when the source clearly says the class is cancelled.',
    'Set status to moved only when the source clearly says the class was moved.',
    'Keep Vietnamese text exactly as shown.',
    'Set confidence from 0 to 1.',
    'Scraped classes:',
    JSON.stringify(pendingItems.map(function(item) {
      return { sourceIndex: item.sourceIndex, sourceText: item.sourceText };
    }))
  ].join('\n');

  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(config.geminiModel) + ':generateContent?key=' + encodeURIComponent(config.geminiApiKey);
  const payload = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: Math.min(2048, Math.max(512, pendingItems.length * 160)),
      responseMimeType: 'application/json',
      responseJsonSchema: schema
    }
  };

  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  // Overload and rate-limit errors pass on their own, so the week waits for the next scheduled run.
  if ([429, 500, 503, 504].includes(response.getResponseCode())) {
    console.log('Gemini returned temporary HTTP ' + response.getResponseCode() + ': ' + response.getContentText().slice(0, 300));
    return null;
  }
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    throw new Error('Gemini API error ' + response.getResponseCode() + ': ' + response.getContentText().slice(0, 1000));
  }

  const body = JSON.parse(response.getContentText());
  const text = body.candidates && body.candidates[0] && body.candidates[0].content &&
    body.candidates[0].content.parts && body.candidates[0].content.parts[0] &&
    body.candidates[0].content.parts[0].text;
  if (!text) throw new Error('Gemini returned no structured timetable data.');
  const result = JSON.parse(text);
  const metadata = result.classes || [];
  const byIndex = {};

  metadata.forEach(function(item) {
    const index = Number(item.sourceIndex);
    if (!Number.isInteger(index) || index < 0 || index >= pendingItems.length || byIndex[index]) {
      throw new Error('Gemini returned an invalid or duplicate sourceIndex.');
    }
    if (!item.courseName || !['scheduled', 'cancelled', 'moved'].includes(item.status)) {
      throw new Error('Gemini returned invalid class metadata.');
    }
    byIndex[index] = item;
  });

  if (metadata.length !== pendingItems.length) {
    throw new Error('Gemini changed the scraped class count. No calendar changes were made.');
  }

  return pendingItems.map(function(pending, index) {
    const item = byIndex[index];
    if (!item) throw new Error('Gemini omitted scraped class ' + index + '.');
    return {
      sourceIndex: index,
      courseName: String(item.courseName || '').trim(),
      courseCode: String(item.courseCode || '').trim(),
      classCode: String(item.classCode || '').trim(),
      room: String(item.room || '').trim(),
      lecturer: String(item.lecturer || '').trim(),
      status: item.status,
      confidence: Number(item.confidence)
    };
  });
}

function reconcilePortalTimeFrames_(items) {
  const selected = {};

  items.forEach(function(item, index) {
    const key = [item.date, Number(item.startPeriod), Number(item.endPeriod)].join('|');
    const current = selected[key];
    if (!current) {
      selected[key] = { item: item, index: index };
      return;
    }

    const currentPriority = portalStatusPriority_(current.item.status);
    const newPriority = portalStatusPriority_(item.status);
    const winner = newPriority >= currentPriority ? { item: item, index: index } : current;
    const removed = winner.index === index ? current.item : item;
    selected[key] = winner;
    console.log(
      'The confirmed VNUK timetable returned more than one class for ' + key +
      '. Kept ' + winner.item.courseName + ' and removed ' + removed.courseName + ' from this sync.'
    );
  });

  const selectedIndexes = {};
  Object.keys(selected).forEach(function(key) {
    selectedIndexes[selected[key].index] = true;
  });
  return items.filter(function(item, index) {
    return selectedIndexes[index];
  });
}

function portalStatusPriority_(status) {
  if (status === 'moved') return 3;
  if (status === 'scheduled') return 2;
  if (status === 'cancelled') return 1;
  return 0;
}

function validateAndPrepareClasses_(items, week) {
  if (!Array.isArray(items)) throw new Error('Gemini classes output is not an array.');

  const unique = {};
  return items.map(function(item, index) {
    const startPeriod = Number(item.startPeriod);
    const endPeriod = Number(item.endPeriod);
    const date = parseIsoDate_(item.date);

    if (!item.courseName || !date || !Number.isInteger(startPeriod) || !Number.isInteger(endPeriod)) {
      throw new Error('Invalid class data at item ' + (index + 1) + '.');
    }
    if (date < week.startDate || date > endOfDay_(week.endDate)) {
      throw new Error('Class date ' + item.date + ' is outside ' + week.label + '.');
    }
    if (startPeriod > LAST_TEACHING_PERIOD || endPeriod > LAST_TEACHING_PERIOD) {
      throw new Error(
        'A class uses period ' + startPeriod + ' to ' + endPeriod +
        ', but university teaching ends after period 14 at 20:50.'
      );
    }
    if (!PERIOD_TIMES[startPeriod] || !PERIOD_TIMES[endPeriod]) {
      throw new Error('No official time exists for a scraped teaching period.');
    }
    if (endPeriod < startPeriod) {
      throw new Error('A class ends before it starts: ' + item.courseName + '.');
    }
    if (Number(item.confidence) < 0.70) {
      throw new Error('Gemini confidence is below 0.70 for: ' + item.sourceText);
    }

    const start = combineDateAndTime_(date, PERIOD_TIMES[startPeriod].start);
    const end = combineDateAndTime_(date, PERIOD_TIMES[endPeriod].end);
    const stableSource = [
      item.courseCode || item.courseName,
      item.classCode || '',
      item.date,
      startPeriod,
      endPeriod
    ].join('|').toLowerCase();
    const id = sha256Hex_(stableSource).slice(0, 32);

    if (unique[id]) throw new Error('Gemini returned a duplicate class: ' + item.courseName + '.');
    unique[id] = true;

    return {
      id: id,
      title: buildTitle_(item),
      courseName: String(item.courseName).trim(),
      courseCode: String(item.courseCode || '').trim(),
      classCode: String(item.classCode || '').trim(),
      room: String(item.room || '').trim(),
      lecturer: String(item.lecturer || '').trim(),
      status: item.status || 'scheduled',
      sourceText: String(item.sourceText || '').trim(),
      start: start,
      end: end,
      startPeriod: startPeriod,
      endPeriod: endPeriod,
      dateText: item.date
    };
  });
}

function buildTitle_(item) {
  const base = String(item.courseCode || item.courseName || 'VNUK class').trim();
  if (item.status === 'cancelled') return 'CANCELLED | ' + base;
  if (item.status === 'moved') return 'MOVED | ' + base;
  return base;
}

function syncWeekToCalendar_(classes, week, sourceHash, config) {
  if (config.dryRun) {
    classes.forEach(function(item) {
      console.log('[DRY RUN] ' + item.title + ' | ' + formatDateTime_(item.start) + ' to ' + formatDateTime_(item.end) + ' | ' + item.room);
    });
    return { missingCount: 0 };
  }

  const calendar = CalendarApp.getCalendarById(config.calendarId);
  if (!calendar) throw new Error('CALENDAR_ID was not found or this account cannot edit it.');

  const rangeStart = startOfDay_(week.startDate);
  const rangeEnd = new Date(startOfDay_(week.endDate).getTime());
  rangeEnd.setDate(rangeEnd.getDate() + 1);
  const activeSlots = {};
  const managedRecords = [];
  let duplicatesRemoved = 0;

  classes.forEach(function(item) {
    activeSlots[buildTimeSlotKey_(item.start, item.end)] = item.id;
  });

  calendar.getEvents(rangeStart, rangeEnd).forEach(function(event) {
    const description = event.getDescription();
    const id = readManagedId_(description);
    if (!id) return;
    managedRecords.push({
      event: event,
      id: id,
      sourceWeek: readManagedWeek_(description),
      slotKey: buildTimeSlotKey_(event.getStartTime(), event.getEndTime()),
      used: false
    });
  });

  classes.forEach(function(item) {
    const description = buildDescription_(item, sourceHash, week);
    const slotKey = buildTimeSlotKey_(item.start, item.end);
    let record = managedRecords.find(function(candidate) {
      return !candidate.used && candidate.id === item.id;
    });
    let event = record ? record.event : null;

    if (!event) {
      managedRecords.forEach(function(candidate) {
        if (candidate.used || candidate.slotKey !== slotKey) return;
        candidate.event.deleteEvent();
        candidate.used = true;
        PropertiesService.getScriptProperties().deleteProperty(missingProperty_(candidate.id));
        duplicatesRemoved += 1;
        console.log('Deleted an old managed VNUK class before recreating the current portal class at ' + slotKey + '.');
      });
    }

    if (event) {
      record.used = true;
      event.setTitle(item.title);
      event.setTime(item.start, item.end);
      event.setLocation(item.room);
      event.setDescription(description);
    } else {
      event = calendar.createEvent(item.title, item.start, item.end, {
        location: item.room,
        description: description
      });
      event.removeAllReminders();
      event.addPopupReminder(30);
    }

    if (item.status === 'cancelled') event.setColor(CalendarApp.EventColor.RED);
    PropertiesService.getScriptProperties().deleteProperty(missingProperty_(item.id));
  });

  managedRecords.forEach(function(record) {
    if (record.used) return;

    if (record.sourceWeek === week.value || activeSlots[record.slotKey]) {
      record.event.deleteEvent();
      PropertiesService.getScriptProperties().deleteProperty(missingProperty_(record.id));
      duplicatesRemoved += 1;
      console.log('Deleted a managed VNUK class that is no longer present in the confirmed portal week at ' + record.slotKey + '.');
    }
  });

  return { missingCount: 0, duplicatesRemoved: duplicatesRemoved };
}

function managedWeekNeedsRepair_(week, weekHash, expectedCount, config) {
  if (config.dryRun) return false;

  const calendar = CalendarApp.getCalendarById(config.calendarId);
  if (!calendar) throw new Error('CALENDAR_ID was not found or this account cannot edit it.');

  const rangeStart = startOfDay_(week.startDate);
  const rangeEnd = new Date(startOfDay_(week.endDate).getTime());
  rangeEnd.setDate(rangeEnd.getDate() + 1);
  const seenSlots = {};
  let currentWeekCount = 0;
  let repair = false;

  calendar.getEvents(rangeStart, rangeEnd).forEach(function(event) {
    const description = event.getDescription();
    const id = readManagedId_(description);
    if (!id) return;

    const slotKey = buildTimeSlotKey_(event.getStartTime(), event.getEndTime());
    if (seenSlots[slotKey]) repair = true;
    seenSlots[slotKey] = true;

    if (readManagedWeek_(description) !== week.value) return;
    currentWeekCount += 1;
    if (readManagedSourceHash_(description) !== weekHash) repair = true;
    if (readManagedSchema_(description) !== SYNC_SCHEMA_VERSION) repair = true;
  });

  if (currentWeekCount !== expectedCount) repair = true;
  return repair;
}

function buildDescription_(item, sourceHash, week) {
  const lines = [
    EVENT_ID_LABEL + item.id,
    'Source: VNUK Cá nhân -> Lịch học',
    'Source week: ' + week.value,
    'Sync schema: ' + SYNC_SCHEMA_VERSION,
    'Date: ' + item.dateText,
    'Periods: ' + item.startPeriod + ' to ' + item.endPeriod,
    'Course: ' + item.courseName
  ];
  if (item.courseCode) lines.push('Course code: ' + item.courseCode);
  if (item.classCode) lines.push('Class code: ' + item.classCode);
  if (item.lecturer) lines.push('Lecturer: ' + item.lecturer);
  const includedBreaks = breaksInsideClass_(item.startPeriod, item.endPeriod);
  if (includedBreaks.length) {
    lines.push('Scheduled breaks inside this class:');
    includedBreaks.forEach(function(itemBreak) {
      lines.push(itemBreak.name + ': ' + itemBreak.start + ' to ' + itemBreak.end);
    });
  }
  if (item.sourceText) lines.push('Portal text: ' + item.sourceText);
  lines.push('Source hash: ' + sourceHash);
  return lines.join('\n');
}

function breaksInsideClass_(startPeriod, endPeriod) {
  return Object.keys(BREAK_TIMES).map(Number).filter(function(period) {
    return period >= startPeriod && period < endPeriod;
  }).map(function(period) {
    return BREAK_TIMES[period];
  });
}

function missingProperty_(id) {
  return 'VNUK_MISSING_' + id;
}

function readManagedId_(description) {
  const match = String(description || '').match(/VNUK_SYNC_ID:([a-f0-9]{32})/i);
  return match ? match[1] : '';
}

function readManagedWeek_(description) {
  const match = String(description || '').match(/^Source week:\s*(.+)$/im);
  return match ? match[1].trim() : '';
}

function readManagedSourceHash_(description) {
  const match = String(description || '').match(/^Source hash:\s*(.+)$/im);
  return match ? match[1].trim() : '';
}

function readManagedSchema_(description) {
  const match = String(description || '').match(/^Sync schema:\s*(.+)$/im);
  return match ? match[1].trim() : '';
}

function combineDateAndTime_(date, timeText) {
  const parts = timeText.split(':').map(Number);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), parts[0], parts[1], 0, 0);
}

function parseIsoDate_(text) {
  const match = String(text || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const value = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  return Number.isNaN(value.getTime()) ? null : value;
}

function startOfDay_(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function endOfDay_(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

function formatDateTime_(date) {
  return Utilities.formatDate(date, VNUK_TIME_ZONE, 'yyyy-MM-dd HH:mm');
}

function buildTimeSlotKey_(start, end) {
  return formatDateTime_(start) + '|' + formatDateTime_(end);
}

function fetchWithSession_(url, options, session) {
  const waits = [2000, 5000, 10000];
  const retryCodes = {
    408: true,
    429: true,
    500: true,
    502: true,
    503: true,
    504: true
  };

  let currentUrl = url;
  let currentOptions = Object.assign({}, options || {});

  for (let redirect = 0; redirect < 6; redirect += 1) {
    currentOptions.followRedirects = false;
    currentOptions.muteHttpExceptions = true;
    currentOptions.headers = Object.assign({}, currentOptions.headers || {});
    if (session.cookie) currentOptions.headers.Cookie = session.cookie;

    let response;
    let code;
    let lastError = null;

    for (let attempt = 0; attempt <= waits.length; attempt += 1) {
      try {
        response = UrlFetchApp.fetch(currentUrl, currentOptions);
        session.cookie = mergeCookies_(session.cookie, response.getAllHeaders());
        if (session.cookie) currentOptions.headers.Cookie = session.cookie;
        code = response.getResponseCode();
        lastError = null;

        if (!retryCodes[code] || attempt === waits.length) break;

        console.log('Temporary VNUK HTTP ' + code + '. Trying again.');
      } catch (error) {
        lastError = error;
        if (attempt === waits.length) break;
        console.log('Temporary VNUK network error. Trying again.');
      }

      Utilities.sleep(waits[attempt] + Math.floor(Math.random() * 500));
    }

    if (lastError) {
      throw new Error(
        'VNUK could not be reached after 4 attempts: ' +
        String(lastError.message || lastError)
      );
    }

    if (code >= 300 && code < 400) {
      const location = headerValue_(response.getAllHeaders(), 'Location');
      if (!location) return response;
      currentUrl = resolveUrl_(currentUrl, location);
      currentOptions = { method: 'get', headers: currentOptions.headers };
      continue;
    }

    if (code < 200 || code >= 300) {
      throw new Error(
        'VNUK stayed unavailable with HTTP ' + code +
        ' after 4 attempts for ' + currentUrl +
        '. The next scheduled sync will try again.'
      );
    }

    session.url = currentUrl;
    session.html = response.getContentText();
    return response;
  }

  throw new Error('Too many redirects while requesting ' + url + '.');
}

function mergeCookies_(existing, headers) {
  const jar = {};
  String(existing || '').split(/;\s*/).forEach(function(pair) {
    const index = pair.indexOf('=');
    if (index > 0) jar[pair.slice(0, index)] = pair.slice(index + 1);
  });

  let setCookie = headerValue_(headers, 'Set-Cookie');
  if (!setCookie) return existing || '';
  if (!Array.isArray(setCookie)) {
    setCookie = String(setCookie).split(/,\s*(?=[^;,=\s]+=[^;]*)/);
  }

  setCookie.forEach(function(line) {
    const first = String(line).split(';')[0];
    const index = first.indexOf('=');
    if (index > 0) jar[first.slice(0, index)] = first.slice(index + 1);
  });

  return Object.keys(jar).map(function(name) { return name + '=' + jar[name]; }).join('; ');
}

function readCookie_(cookie, name) {
  const match = String(cookie || '').match(new RegExp('(?:^|;\s*)' + name + '=([^;]*)'));
  return match ? match[1] : '';
}

function describePage_(html) {
  const text = htmlToText_(String(html || '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' '));
  return 'characters=' + String(html || '').length + ' | text="' + text.slice(0, 120) + '"';
}

function headerValue_(headers, wanted) {
  const key = Object.keys(headers || {}).find(function(name) {
    return name.toLowerCase() === wanted.toLowerCase();
  });
  return key ? headers[key] : '';
}

function readAttribute_(tag, name) {
  const pattern = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const match = String(tag || '').match(pattern);
  return match ? decodeHtml_(match[1] || match[2] || match[3] || '') : '';
}

function htmlToText_(html) {
  return decodeHtml_(String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function decodeHtml_(text) {
  const entities = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '
  };
  return String(text || '')
    .replace(/&#(\d+);/g, function(_, number) { return String.fromCharCode(Number(number)); })
    .replace(/&#x([0-9a-f]+);/gi, function(_, number) { return String.fromCharCode(parseInt(number, 16)); })
    .replace(/&([a-z]+);/gi, function(all, name) { return Object.prototype.hasOwnProperty.call(entities, name.toLowerCase()) ? entities[name.toLowerCase()] : all; });
}

function resolveUrl_(base, relative) {
  if (/^https?:\/\//i.test(relative)) return relative;
  const baseMatch = String(base).match(/^(https?:\/\/[^/]+)(\/.*)?$/i);
  if (!baseMatch) throw new Error('Cannot resolve URL: ' + relative);
  if (relative.indexOf('//') === 0) return baseMatch[1].split(':')[0] + ':' + relative;
  if (relative.charAt(0) === '/') return baseMatch[1] + relative;
  const path = (baseMatch[2] || '/').replace(/[?#].*$/, '').replace(/\/[^/]*$/, '/');
  const combined = path + relative;
  const segments = [];
  combined.split('/').forEach(function(segment) {
    if (!segment || segment === '.') return;
    if (segment === '..') segments.pop(); else segments.push(segment);
  });
  return baseMatch[1] + '/' + segments.join('/');
}

function sha256Hex_(value) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value), Utilities.Charset.UTF_8)
    .map(function(byte) { return ('0' + ((byte + 256) % 256).toString(16)).slice(-2); })
    .join('');
}

function notifyError_(error) {
  try {
    const properties = PropertiesService.getScriptProperties();
    const email = properties.getProperty('ALERT_EMAIL');
    if (!email) return;
    MailApp.sendEmail({
      to: email,
      subject: 'VNUK calendar sync failed',
      body: String(error && error.stack ? error.stack : error)
    });
  } catch (notificationError) {
    console.log('Could not send failure email: ' + notificationError);
  }
}

