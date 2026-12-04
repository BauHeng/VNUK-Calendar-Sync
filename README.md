# VNUK Timetable to Google Calendar

A Google Apps Script that reads the VNUK student timetable every 6 hours and keeps a dedicated Google Calendar in sync. Gemini only cleans up class text; dates and periods come straight from the portal table.

Files: [`Code.gs`](Code.gs) is the complete script. [`test/`](test) runs it in Node with Apps Script stand-ins.

## 1. What this app does

This guide creates a personal cloud app that reads the VNUK timetable and updates a separate Google Calendar.

The app runs in Google Apps Script. Google runs it in the cloud, so your computer can be turned off.

Every run performs these actions:

1. Opens http://daotao.vnuk.udn.vn/ and retries temporary server errors up to four times before stopping safely.
1. Logs in with the account stored in Script Properties.
1. Opens Cá nhân, then Lịch học.
1. Reads every available week from the dropdown with id="week".
1. Sends the exact selected option value to /sinhvien/lichhoc/load_tkb with a POST request.
1. Uses the required form field named id.
1. Confirms that the returned timetable has seven consecutive dates and starts on the date inside the exact dropdown option value.
1. Removes hidden old timetable rows before reading class cells.
1. Reads the dates, course cells, and occupied period columns from the timetable HTML.
1. Fetches a changed or damaged week a second time and requires the same timetable before changing Calendar.
1. Uses Gemini only when new class text is not already saved in the local cache.
1. Deletes an old managed class when the current portal class changed, moved, or disappeared.
1. Creates the current portal class and keeps only one managed VNUK course for each exact date, start time, and end time.
1. Repeats the process every 6 hours.

Gemini does not choose the class date, starting period, or ending period. The script reads those values directly from the school timetable.

## 2. Fast setup overview

Complete these steps in order:

1. Create a Google Apps Script project.
1. Paste all of this repository's Code.gs into the Apps Script Code.gs.
1. Set the project time zone to Asia/Ho_Chi_Minh.
1. Run createVnukCalendar and copy the new calendar ID.
1. Create a Gemini API key.
1. Add the required Script Properties.
1. Run testVnukConnection.
1. Run syncVnukCalendar while DRY_RUN is true.
1. Compare the preview with the school timetable.
1. Change DRY_RUN to false and run the sync again. This first real run verifies the portal twice, removes old managed classes, and recreates the current portal classes.
1. Run installSixHourTrigger.

Do not install the trigger until the connection test, preview, and first real synchronization all succeed.

## 3. What you need

Prepare these items:

1. A Google account.
1. Your own working VNUK student account.
1. A Gemini API key from Google AI Studio.
1. About 20 minutes for setup and testing.

The app does not need a local computer, server, database, web app deployment, or service account.

Use only your own school account. Keep the Apps Script project private.

## 4. Create the Apps Script project

1. Open https://script.google.com/home.
1. Select New project.
1. Rename it to VNUK Calendar Sync.
1. Open Code.gs.
1. Delete the example code.
1. Open Code.gs in this repository.
1. Copy all of its code.
1. Paste it into Code.gs.
1. Select Save project.

Only five main functions normally appear in the Apps Script function menu:

1. syncVnukCalendar
1. testVnukConnection
1. createVnukCalendar
1. installSixHourTrigger
1. removeVnukTriggers

The other functions end with an underscore. They are private helper functions, so Apps Script may hide them from the function menu.

## 5. Set the time zone

1. Open Project Settings.
1. Find the time zone setting.
1. Select Asia/Ho_Chi_Minh.
1. Save the setting.

A wrong time zone can create events on the wrong day or at the wrong hour.

## 6. Create the dedicated Google Calendar

The app should use a separate calendar. This protects normal personal events.

1. Return to the Apps Script editor.
1. Select createVnukCalendar from the function menu.
1. Select Run.
1. Approve the requested Google permissions.
1. Open the execution log.
1. Find the line beginning with CALENDAR_ID=.
1. Copy everything after the equals sign.

The new calendar is named VNUK Timetable.

Run this function only once unless you intentionally want another calendar.

## 7. Create the Gemini API key

1. Open https://aistudio.google.com/apikey.
1. Sign in with the Google account that owns the Apps Script project.
1. Select Create API key.
1. Copy the key.
1. Keep it private.
1. Do not paste it directly into Code.gs.

The script uses gemini-3.5-flash-lite by default. Google describes its Flash Lite models as suitable for high frequency and lightweight work.

Model availability and free usage limits can change. Rate limits can also differ by model, project, and usage tier. Check these official pages when needed:

1. Models: https://ai.google.dev/gemini-api/docs/models
1. Rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
1. Pricing: https://ai.google.dev/gemini-api/docs/pricing

## 8. Add Script Properties

Script Properties keep passwords and keys outside the source code.

1. Open Project Settings.
1. Find Script Properties.
1. Select Add script property for every property below.

### 8.1 Required properties

1. Property: VNUK_LOGIN_URL
   - Value: http://daotao.vnuk.udn.vn/
1. Property: VNUK_USERNAME
   - Value: your VNUK account name
1. Property: VNUK_PASSWORD
   - Value: your VNUK password
1. Property: GEMINI_API_KEY
   - Value: your Gemini API key
1. Property: CALENDAR_ID
   - Value: the ID printed by createVnukCalendar
1. Property: DRY_RUN
   - Initial value: true

### 8.2 Recommended properties

1. Property: GEMINI_MODEL
   - Value: gemini-3.5-flash-lite
1. Property: FUTURE_WEEKS
   - Value: 30
1. Property: GEMINI_MAX_CALLS_PER_RUN
   - Value: 1
1. Property: GEMINI_DAILY_REQUEST_BUDGET
   - Value: 4
1. Property: ALERT_EMAIL
   - Value: the email address that should receive failure alerts

The value 1 allows at most one Gemini request in a single sync. The value 4 allows at most four Gemini requests on one calendar day in the Asia/Ho_Chi_Minh time zone. Four is a conservative app limit because the trigger can run four times each day. It does not describe or change Google account quota.

### 8.3 Optional recovery properties

Use these only if the login form changes and automatic field detection fails:

1. VNUK_USERNAME_FIELD
1. VNUK_PASSWORD_FIELD
1. VNUK_SCHEDULE_URL

Do not create properties for the weekly endpoint. The confirmed endpoint and payload field are already built into the code.

## 9. Test the VNUK connection

This is the most important test.

1. Return to the Apps Script editor.
1. Select testVnukConnection.
1. Select Run.
1. Approve new permissions if Google asks.
1. Open the execution log.

The test does not call Gemini and does not change Google Calendar.

It checks these items:

1. The login page opens.
1. The login form is read, or the fixed /dang-nhap login endpoint is used when VNUK sends a page without a form.
1. The account logs in successfully.
1. The authenticated cookies are kept.
1. The Lịch học link is found.
1. The week dropdown is found.
1. The option values are read exactly as the school provides them.
1. The first four weeks are requested.
1. Each returned table contains seven consecutive dates and starts on the requested option value date.
1. The class cells and period spans can be read.

A successful log looks similar to this:

Lịch học URL: http://daotao.vnuk.udn.vn/sinhvien/lichhoc

Week request URL: http://daotao.vnuk.udn.vn/sinhvien/lichhoc/load_tkb

Week payload field: id

Tuần 1: verified automatically, 0 classes

Tuần 2: verified automatically, 5 classes

The class numbers can be different.

## 10. Why the weekly request now works

The VNUK dropdown contains values such as:

1|2026-08-10

2|17-08-2026

3|24-08-2026

The date format inside the first value differs from later values. The script does not change these values.

For each week, the script sends the exact option value using this request:

1. Method: POST
1. URL: http://daotao.vnuk.udn.vn/sinhvien/lichhoc/load_tkb
1. Form field: id
1. Form value: the exact dropdown option value
1. Response type: HTML with UTF 8 text

This replaces the earlier form guessing method that returned the wrong week.

## 11. Run a safe preview

Keep DRY_RUN set to true.

1. Select syncVnukCalendar.
1. Select Run.
1. Wait for the execution to finish.
1. Open the execution log.

The preview logs in, reads the timetable, and prepares the events. It calls Gemini only for class text that is not already in the cache. It does not change Google Calendar.

Check several classes for:

1. Course name
1. Date
1. Starting time
1. Ending time
1. Room
1. Class group
1. Lecturer when available

Compare the preview with Cá nhân, then Lịch học on the school website.

If any date or time is wrong, keep DRY_RUN set to true and stop before real synchronization.

## 12. Enable real Calendar synchronization

Continue only after the preview is correct.

1. Open Project Settings.
1. Change DRY_RUN from true to false.
1. Save the property.
1. Return to the editor.
1. Run syncVnukCalendar.
1. Open Google Calendar.
1. Enable the VNUK Timetable calendar.
1. Compare the created events with the VNUK timetable.

Each managed event contains an internal synchronization ID. The script uses this ID to update the correct event later.

The first real run uses the new synchronization schema, so it checks every selected week again. A week that needs an update or Calendar repair is downloaded twice. Both downloads must contain the same current timetable before the script deletes or creates an event.

If a managed Calendar event contains a different class in the same time frame, the script deletes that old event and creates the class shown by the confirmed portal timetable. If a class moved, the script deletes its old managed event and creates it at the new date and time. If a class disappeared, the script deletes its old managed event after the two portal checks agree.

Only events whose description contains VNUK_SYNC_ID are managed. Personal events and other calendar entries without that marker are not edited or deleted.

New events receive a popup reminder 30 minutes before the class.

## 13. Install the 6 hour cloud trigger

1. Select installSixHourTrigger.
1. Select Run.
1. Approve any requested permission.
1. Open Triggers in Apps Script.
1. Confirm that syncVnukCalendar appears as a time based trigger.

Google runs the trigger roughly every 6 hours. It does not promise an exact minute.

Your computer can be turned off. The project continues running in the Google cloud.

Official trigger documentation: https://developers.google.com/apps-script/guides/triggers/installable

## 14. Official VNUK period times

1. Period 1: 07:00 to 07:50
1. Period 2: 07:50 to 08:40
1. Period 3: 08:50 to 09:40
1. Period 4: 09:50 to 10:40
1. Period 5: 10:40 to 11:30
1. Period 6: 11:40 to 12:30
1. Period 7: 13:30 to 14:20
1. Period 8: 14:20 to 15:10
1. Period 9: 15:20 to 16:10
1. Period 10: 16:20 to 17:10
1. Period 11: 17:10 to 18:00
1. Period 12: 18:10 to 19:00
1. Period 13: 19:10 to 20:00
1. Period 14: 20:00 to 20:50

### 14.1 Breaks

1. After period 2: 08:40 to 08:50
1. After period 3: 09:40 to 09:50
1. After period 5: 11:30 to 11:40
1. After period 6: 12:30 to 13:30 lunch break
1. After period 8: 15:10 to 15:20
1. After period 9: 16:10 to 16:20
1. After period 11: 18:00 to 18:10
1. After period 12: 19:00 to 19:10

The app keeps a class as one event when it spans a break. The event description lists each break inside that class.

### 14.2 Period columns 15 and 16

The website displays period columns 15 and 16, but the official teaching schedule ends after period 14 at 20:50.

The script applies these safety rules:

1. Empty columns 15 and 16 are accepted.
1. An occupied column 15 or 16 stops the complete synchronization run.
1. No Calendar changes are made for that failed week.
1. The script never invents a class time after 20:50.

## 15. How class periods become Calendar times

The app reads the occupied timetable cell and its colspan value.

Examples:

1. Operations Management spans periods 1 through 3.
   - Calendar time: 07:00 to 09:40
   - Included break: 08:40 to 08:50
1. Ho Chi Minh Ideology spans periods 4 through 6.
   - Calendar time: 09:50 to 12:30
   - Included break: 11:30 to 11:40
1. Business Capstone spans periods 7 through 10.
   - Calendar time: 13:30 to 17:10
   - Included breaks: 15:10 to 15:20 and 16:10 to 16:20
1. Governance and Ethics in Digital Business spans periods 10 through 12.
   - Calendar time: 16:20 to 19:00
   - Included break: 18:00 to 18:10

The number in final parentheses, such as (1) or (2), is treated as a class group. It is not treated as the period length.

## 16. How updates are handled

### 16.1 Changed weeks

The script creates a hash for each weekly timetable.

1. An unchanged week with a matching and healthy Calendar state is skipped.
1. A changed week or damaged Calendar week is fetched a second time.
1. Both portal responses must have the same sanitized timetable hash.
1. Hidden rows marked with display:none, hidden, aria-hidden, or a common hidden CSS class are removed before parsing.
1. Class text uses saved Gemini results when the same text was processed before.
1. Only new class text is sent to Gemini.
1. The new hash is saved only after a successful Calendar update.

This reduces unnecessary Gemini requests and Calendar edits.

### 16.2 Gemini free tier protection

The code uses several controls to reduce Gemini API usage:

1. An unchanged week makes no Gemini request.
1. An empty changed week makes no Gemini request.
1. Repeated class text uses metadata saved in Script Properties.
1. Duplicate class text is sent only once, even when it appears on several dates in the same week.
1. All new text for one week is grouped into one structured JSON request.
1. GEMINI_MAX_CALLS_PER_RUN is 1 by default, so one sync can make at most one Gemini request.
1. GEMINI_DAILY_REQUEST_BUDGET is 4 by default, so the app can make at most four Gemini requests during one local calendar day.
1. A small output token limit is calculated from the number of new class texts.
1. The code does not retry Gemini immediately after an API error. The next scheduled run becomes the retry.
1. If another changed week needs new Gemini work after the request budget is used, the script safely defers that week. It does not change its Calendar events and does not save its week hash. A later 6 hour run tries it again.

These controls reduce the chance of reaching a free tier limit. They cannot guarantee that a Google quota will never be reached because Google can change limits and can apply different limits to different projects. Check the official rate limit page before increasing either property.

### 16.3 Existing events

The script searches only the dedicated VNUK Timetable calendar.

It manages only events containing its own synchronization marker. It does not edit unrelated events.

For each exact date, start time, and end time, the script allows only one managed VNUK event.

1. The script compares managed events with the current confirmed portal week.
1. An exact matching class ID is updated in place.
1. A different managed class in the same time frame is deleted before the current portal class is created.
1. If a moved class and an old class appear in one confirmed portal time frame, the moved class wins.
1. If two confirmed entries have the same status, the final current entry in the confirmed portal response wins. The execution log records both names and the selected class.

### 16.4 Moved or removed classes

The portal remains the source of truth.

1. The script downloads the affected week twice.
1. If the two sanitized timetables differ, the script makes no Calendar changes and tries again during the next run.
1. If both results agree, an old managed event that is no longer present is deleted.
1. A moved class is created at the current portal date and time.
1. Personal events without VNUK_SYNC_ID are never edited or deleted.

## 17. Security and privacy

1. Keep the username, password, and API key in Script Properties.
1. Do not put private values inside Code.gs.
1. Do not share the Apps Script project.
1. Anyone who can edit the project can read its Script Properties.
1. The script sends only timetable class text to Gemini.
1. The script does not send the VNUK username, password, cookies, or API key to Gemini.
1. Use the app only with your own VNUK account.
1. If VNUK adds a CAPTCHA or verification code, automatic login may stop working.

## 18. Troubleshooting

### 18.1 Login failed

Check these properties:

1. VNUK_LOGIN_URL
1. VNUK_USERNAME
1. VNUK_PASSWORD

If the password changes, update the stored value immediately.

When VNUK refuses the account, the error quotes the portal's own message, for example "Mã sinh viên không tồn tại trên hệ thống." (the student ID does not exist).

### 18.2 Username or password field not found

Open the VNUK login page and inspect the input field names.

Add these optional properties with the exact field names:

1. VNUK_USERNAME_FIELD
1. VNUK_PASSWORD_FIELD

### 18.3 Lịch học link not found

Log in normally and confirm that Cá nhân, then Lịch học still exists.

If the link address changed, copy the complete Lịch học URL into VNUK_SCHEDULE_URL.

### 18.4 Returned timetable has the wrong week

VNUK currently has a date overlap in its week list. Week 11 ends on 25 October 2026, but Week 12 also starts on 25 October 2026. The Week 12 label says 25 October through 1 November, so the label covers eight dates.

The exact Week 12 option value is 12|25-10-2026. The timetable endpoint uses 25 October as its starting date and returns seven rows from 25 October through 31 October. The label ending date is wrong.

The updated script does not assume that the visible label is correct. It sends the exact option value, checks that the first returned row matches the date inside that value, checks that all seven row dates are consecutive, then uses the scraped range from 25 October through 31 October for Google Calendar.

The code also records the source week and synchronization schema inside every managed Calendar event. This helps the script identify the correct managed events during a repair.

If you see an older error that compares 25 October through 31 October with 25 October through 1 November, replace all code in Code.gs with this repository's current Code.gs. Save the project, keep DRY_RUN set to true, then run syncVnukCalendar again.

For the current Week 12 data, the execution log should report that the label and returned range differ. It should say that the seven scraped dates were used. This is an information message, not an error.

The confirmed request must remain:

1. URL path: /sinhvien/lichhoc/load_tkb
1. Method: POST
1. Form field: id
1. Form value: the exact dropdown option value

If VNUK changes any of these details, the code must be updated.

Do not replace the option value with a manually formatted date.

### 18.5 Timetable table not found

Open the Response tab for the load_tkb request in Developer Tools.

Confirm that the response still contains a complete &lt;table> with Tiết 1, Tiết 16, and Thứ 2.

### 18.6 Row does not contain 16 period columns

VNUK sometimes leaves empty cells off the end of a day row. For example, a row may stop after period 13 when periods 14, 15, and 16 are empty.

The updated script accepts these missing trailing cells and treats them as empty. It writes a clear message in the execution log. It still stops if a row extends beyond the 16 columns shown by VNUK.

If you still see the older error saying that a row covers fewer than 16 columns, replace all code in Code.gs with this repository's current Code.gs. Save the project, then run syncVnukCalendar again while DRY_RUN is true.

### 18.7 Period 15 or 16 is occupied

The script stops because no official teaching time exists after period 14.

Check the school website. Ask the university for clarification if the occupied cell is real.

### 18.8 Gemini error

Check GEMINI_API_KEY and GEMINI_MODEL.

Confirm that the API key is active and that the selected model is available.

If the log says that a week was deferred because the Gemini request budget is used, the script has not failed. It kept that week unchanged and will try it during the next 6 hour run.

Keep GEMINI_MAX_CALLS_PER_RUN set to 1 and GEMINI_DAILY_REQUEST_BUDGET set to 4 unless the quota shown for your own Google AI project supports a higher value.

If Gemini returns HTTP 429, do not run the function repeatedly. Wait for a later scheduled run and check https://ai.google.dev/gemini-api/docs/rate-limits.

### 18.9 Calendar ID error

Confirm that CALENDAR_ID contains the value printed by createVnukCalendar.

Confirm that the current Google account can edit the calendar.

### 18.10 Authorization required

Run syncVnukCalendar manually and approve the permissions. A background trigger cannot open a permission window.

### 18.11 Trigger stopped

1. Open Executions and inspect failed runs.
1. Open Triggers and confirm that the trigger exists.
1. Run installSixHourTrigger again when needed.

### 18.12 Courses still appear side by side

1. Replace all code in Code.gs with this repository's Code.gs.
1. Keep DRY_RUN set to true and run syncVnukCalendar once to verify the preview.
1. Set DRY_RUN to false and run syncVnukCalendar once manually. A dry run never deletes an event.
1. Open the execution log and find Confirmed the current portal timetable twice.
1. Open one remaining VNUK event and confirm that its description contains VNUK_SYNC_ID and Sync schema: v5-portal-authority.

If an old duplicate does not contain VNUK_SYNC_ID, the script treats it as an unrelated event for safety. Delete that old copy manually. Future events created by this script include the marker and are protected from duplication.

### 18.13 More than one class in the same time frame

The current code no longer stops at the older more than one class in the same time frame error.

1. Replace all code in Code.gs with this repository's Code.gs.
1. Save the project.
1. Keep DRY_RUN set to true and run syncVnukCalendar.
1. Check the log for Confirmed the current portal timetable twice.
1. If the portal HTML contains a hidden old row, the parser removes it before class extraction.
1. If the confirmed visible data still contains two entries in one time frame, moved takes priority over scheduled, and scheduled takes priority over cancelled. Equal statuses use the final current entry in the confirmed response.
1. Set DRY_RUN to false and run the sync once. The old managed event is deleted and the selected current portal class is recreated.

### 18.14 HTTP 502 or temporary VNUK server error

An HTTP 502 error happens before login when the VNUK server or its gateway cannot answer the request correctly. It is not caused by the VNUK password, Gemini, or Google Calendar.

The current code retries HTTP 408, 429, 500, 502, 503, and 504 responses. It makes up to four attempts with increasing waits of about 2 seconds, 5 seconds, and 10 seconds.

If all four attempts fail, the script stops before changing Calendar. The next scheduled execution tries again automatically.

Do not run the sync many times in a row while VNUK is unavailable. You do not need to remove or reinstall the trigger after this error.

### 18.15 VNUK login form unavailable

Older code stopped with an error such as "VNUK login form unavailable" or "No login form with a password field was found". The log showed a login page with only 38 characters and no form. The same page opened in a browser shows the normal login form, so VNUK sent Google's servers a different page.

The VNUK login form is fixed. It sends username and password to /dang-nhap. The current code reads the form when the page contains one. When the form is missing, the code writes "No login form was found" to the log with the size and text of the page it received, then sends the login directly to http://daotao.vnuk.udn.vn/dang-nhap.

1. Replace all code in Code.gs with this repository's current Code.gs.
1. Save the project.
1. Run testVnukConnection.
1. Open the execution log.

If the log lists the weeks and their classes, the login works. Run syncVnukCalendar while DRY_RUN is true.

If the error says "VNUK rejected the login", the request reached VNUK. The quoted text is the portal's own message. Correct VNUK_USERNAME or VNUK_PASSWORD.

If the error says "VNUK did not return a logged-in page", VNUK also answered the login request with a short page. The error shows the size and text of that page. Wait for the next scheduled run. If every run fails this way for a full day, VNUK is refusing requests from Google servers, and a change to the code cannot fix that. Open the portal in a browser to confirm that it is online.

Do not set VNUK_USERNAME_FIELD or VNUK_PASSWORD_FIELD for this error. The default field names, username and password, are correct. When those properties are set, they still apply when the form is missing.

## 19. Normal maintenance

1. Check the dedicated calendar after the first few automatic runs.
1. Review failure emails.
1. Check Apps Script executions after a VNUK website redesign.
1. Update VNUK_PASSWORD after changing the school password.
1. Review Gemini model availability and pricing occasionally.
1. Keep the script private.

## 20. Stop or remove the app

To stop automatic synchronization:

1. Run removeVnukTriggers.
1. Confirm that the trigger disappears from the Apps Script Triggers page.

To remove everything:

1. Remove the trigger.
1. Delete the VNUK Timetable calendar if it is no longer needed.
1. Delete the Apps Script project.
1. Delete or revoke the Gemini API key.

## 21. Final checklist

Complete every item before relying on the automation:

1. The project time zone is Asia/Ho_Chi_Minh.
1. The full code is saved in Code.gs.
1. The dedicated calendar exists.
1. Every required Script Property is present.
1. testVnukConnection verifies four weeks.
1. The dry run shows correct class dates and times.
1. The first real sync creates correct events.
1. Breaks appear in descriptions when classes span them.
1. Period columns 15 and 16 remain empty.
1. The 6 hour trigger appears in Apps Script.
1. GEMINI_MAX_CALLS_PER_RUN is 1.
1. GEMINI_DAILY_REQUEST_BUDGET is 4.
1. Failure emails work when ALERT_EMAIL is configured.
1. A manual real sync confirms each changed or damaged portal week twice.
1. A moved or changed class replaces the old managed event.
1. Only one VNUK course remains in each exact time frame.

After these checks pass, Google will continue updating the VNUK timetable while the computer is turned off.

## Tests

The tests load Code.gs unchanged in Node, with stand-ins for the Apps Script services. Some of them send a login with a made-up student ID to the real VNUK portal, so they need internet access. No real account is used.

PowerShell:

```powershell
$env:TZ = 'Asia/Ho_Chi_Minh'; node test/test.js
```

macOS or Linux:

```sh
TZ=Asia/Ho_Chi_Minh node test/test.js
```

## License

This project is dual-licensed. You may use, modify and share it under either of these licenses, at your choice:

- [GNU General Public License v3.0](LICENSE-GPL-3.0)
- [GNU Affero General Public License v3.0](LICENSE-AGPL-3.0)

SPDX-License-Identifier: `GPL-3.0-only OR AGPL-3.0-only`
