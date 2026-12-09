/* global console */
// Builds the synthetic Tickly calibration dataset. Deterministic: same seed, same bytes.
// Run: node examples/calibration/generate.mjs
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const SEED = 20261209;
const N_TOTAL = 160;
const N_LABELLED = 100;
const FAILS_LABELLED = 45;
const FAILS_UNLABELLED = 27;
const TS = "2026-12-09T12:00:00.000Z";
const dir = import.meta.dirname;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const pick = (xs) => xs[Math.floor(rng() * xs.length)];
function shuffle(xs) {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Template: topic, exists (feature phrase for the automatic "says it does not exist" defect, or null),
// q (question phrasings), ok (correct answers), extra (correct extra sentences),
// bad (hand-written defects as [type, answer, critique]; a trailing digit on the type is ignored).
const T = (topic, exists, q, ok, extra, bad) => ({ topic, exists, q, ok, extra, bad });

const TEMPLATES = [
  T("adding a task", null,
    ["How do I add a new task?", "What's the quickest way to create a task in Tickly?", "how can i make a task"],
    ["Tap the blue + button at the bottom right of the screen. On the web app you can also press N.",
     "On the phone apps, tap the blue + button at the bottom right. On the web app, press N to start a new task."],
    [`Typing a date such as "tomorrow 5pm" in the title sets the due date.`],
    [["menu_path", "Open the sidebar, choose Tasks, then tap New task.", "Gives an invented menu path (Sidebar > Tasks > New task) instead of the + button or the N shortcut."],
     ["invented_feature", "Tap the microphone icon and say your task out loud, or forward an email to your Tickly inbox.", "Invents voice entry and an email inbox, which Tickly does not have."],
     ["subtle_menu", "Tap the blue + button at the bottom right of the screen. On the web app you can also press T.", "Gives T as the web shortcut for a new task; it is N."]]),
  T("creating a list", "separate lists",
    ["How do I create a new list?", "Where do I make a list?", "Can I set up a separate list for work?"],
    ["Open the sidebar, go to Lists, then choose New list.", "Go to Sidebar > Lists > New list and give it a name."],
    ["Each list can have one of 12 colours."],
    [["menu_path", "Go to Settings > Lists > Add list.", "Gives an invented menu path (Settings > Lists > Add list); lists are created from Sidebar > Lists > New list."],
     ["subtle_menu", "Open the sidebar, go to Projects, then choose New list.", "Names the menu Projects instead of Lists."],
     ["subtle_number", "Go to Sidebar > Lists > New list. You can give each list one of 15 colours.", "Says 15 list colours; there are 12."]]),
  T("free plan limits", null,
    ["What are the limits on the free plan?", "How many lists and tasks can I have for free?", "Is there a cap on tasks if I don't pay?"],
    ["The free plan allows up to 5 lists and 100 active tasks. Tickly Plus removes both limits.",
     "On the free plan you can have 5 lists and 100 active tasks. Upgrading to Plus lifts both limits."],
    [],
    [["wrong_number", "The free plan allows up to 10 lists and 500 active tasks.", "States the free limits as 10 lists and 500 tasks; they are 5 lists and 100 active tasks."],
     ["subtle_number", "The free plan allows up to 6 lists and 100 active tasks. Tickly Plus removes both limits.", "Says 6 lists; the free plan allows 5."],
     ["invented_feature", "The free plan has no limit on lists or tasks, but only keeps 30 days of history.", "Denies the real list and task limits and invents a 30-day history limit."]]),
  T("Tickly Plus price", null,
    ["How much is Tickly Plus?", "What does Plus cost?", "price of the paid plan?"],
    ["Tickly Plus costs £3.50 a month or £35 a year.", "Plus is £3.50 per month, or £35 if you pay yearly."],
    ["It removes the limits on lists and tasks."],
    [["wrong_price", "Tickly Plus costs £5 a month or £50 a year.", "Gives the Plus price as £5 a month or £50 a year; it is £3.50 a month or £35 a year."],
     ["subtle_number", "Tickly Plus costs £3.50 a month or £38 a year.", "Gives the yearly price as £38; it is £35."],
     ["invented_feature", "Tickly Plus costs £3.50 a month or £35 a year, and there is a lifetime option for £99.", "Invents a £99 lifetime option."]]),
  T("Tickly Team price", null,
    ["How much is the Team plan?", "What's the price of Tickly Team for a small business?", "Team plan cost per person?"],
    ["Tickly Team costs £6 per user per month, with a minimum of 3 users.", "The Team plan is £6 per user each month and needs at least 3 users."],
    [],
    [["wrong_price", "Tickly Team costs £6 a month for the whole team.", "Treats £6 as a flat team price; it is £6 per user per month."],
     ["subtle_number", "Tickly Team costs £6 per user per month, with a minimum of 5 users.", "Says the minimum is 5 users; it is 3."],
     ["wrong_price", "Tickly Team costs £12 per user per month, with a minimum of 10 users.", "Gives £12 per user and a minimum of 10; it is £6 per user and 3 users."]]),
  T("student discount", "a student discount",
    ["Is there a student discount?", "Do you do discounts for students?", "how do I get cheaper plus as a student"],
    ["Yes. Students with a university email get 40% off Tickly Plus. Apply it under Settings > Billing > Student discount.",
     "Students with a university email can get 40% off Plus. Go to Settings > Billing > Student discount to claim it."],
    ["That works out at £2.10 a month or £21 a year."],
    [["wrong_number", "Yes, students get 60% off Tickly Plus under Settings > Billing > Student discount.", "Says 60% off; the student discount is 40%."],
     ["subtle_menu", "Yes. Students with a university email get 40% off Plus. Apply it under Settings > Account > Student discount.", "Gives Settings > Account > Student discount; the path is Settings > Billing > Student discount."],
     ["invented_feature", "Yes, students get 40% off Plus. Email support a photo of your student card and they will apply it.", "Invents a support-email process; the discount is applied under Settings > Billing."],
     ["wrong_price", "Yes. Students pay a flat £1 a month for Tickly Plus.", "Gives a flat £1 a month; the discount is 40% off Plus."]]),
  T("reminders", "reminders",
    ["How do I set a reminder?", "Can I get notified when a task is due?", "How many reminders can one task have?"],
    ["Reminders are part of Tickly Plus. Open the task, tap the bell icon and pick a date and time. Each task can have up to 3 reminders.",
     "You need Tickly Plus for reminders. Open a task, tap the bell icon, then choose a date and time. A task can have up to 3 reminders."],
    [],
    [["menu_path", "Open the task, tap the clock icon and choose Remind me. Reminders are free on every plan.", "Uses a clock icon and says reminders are free; reminders use the bell icon and need Plus."],
     ["subtle_number", "Reminders are part of Tickly Plus. Open the task, tap the bell icon and pick a date and time. Each task can have up to 4 reminders.", "Says up to 4 reminders per task; the limit is 3."],
     ["wrong_price", "Reminders are only available on Tickly Team. Open the task, tap the bell icon and pick a date and time.", "Says reminders need Team; they are part of Plus."]]),
  T("repeating tasks", "repeating tasks",
    ["Can I make a task repeat every week?", "How do I set up a repeating task?", "Can tasks repeat every 3 days?"],
    ["Open the task and tap Repeat. You can choose daily, weekly, monthly or yearly. Custom intervals such as every 3 days are not available.",
     "Tap Repeat on the task and pick daily, weekly, monthly or yearly. You cannot set custom intervals like every 3 days."],
    [],
    [["invented_feature", "Yes. Tap Repeat and choose Custom to repeat every 3 days or on the first Monday of each month.", "Invents custom repeat intervals, which Tickly does not have."],
     ["menu_path", "Go to Settings > Tasks > Repeat and pick daily, weekly, monthly or yearly.", "Gives an invented menu path; Repeat is on the task itself."],
     ["subtle_menu", "Open the task and tap Recurrence. You can choose daily, weekly, monthly or yearly.", "Calls the button Recurrence; it is called Repeat."]]),
  T("subtasks", "subtasks",
    ["How many subtasks can a task have?", "Can I nest subtasks inside subtasks?", "how do subtasks work"],
    ["A task can have up to 20 subtasks. Subtasks go one level deep only, so you cannot add subtasks to a subtask.",
     "You can add up to 20 subtasks to a task, but only one level deep. A subtask cannot have subtasks of its own."],
    [],
    [["subtle_number", "A task can have up to 21 subtasks. Subtasks go one level deep only.", "Says up to 21 subtasks; the limit is 20."],
     ["invented_feature", "A task can have up to 20 subtasks, and you can nest them up to 3 levels deep.", "Invents 3 levels of nesting; subtasks are one level only."],
     ["wrong_number", "A task can have up to 50 subtasks. Subtasks go one level deep only.", "Says up to 50 subtasks; the limit is 20."]]),
  T("tags", "tags",
    ["How do I add tags?", "How many tags can one task have?", "Can I tag tasks?"],
    ["Type # followed by the tag name in the task title, or use the Tags field. A task can have up to 10 tags.",
     "Add a tag by typing # and the tag name in the title, or by using the Tags field. Each task can have up to 10 tags."],
    [],
    [["subtle_number", "Type # followed by the tag name in the task title, or use the Tags field. A task can have up to 11 tags.", "Says up to 11 tags; the limit is 10."],
     ["subtle_menu", "Type @ followed by the tag name in the task title, or use the Labels field. A task can have up to 10 tags.", "Uses @ and a Labels field; tags use # and the Tags field."],
     ["invented_feature", "Type # followed by the tag name. Tags can also be nested, for example #work/email, up to 10 per task.", "Invents nested tags, which Tickly does not have."]]),
  T("dark mode", "a dark theme",
    ["How do I turn on dark mode?", "Is there a dark theme?", "Where do I change the theme?"],
    ["Go to Settings > Appearance > Theme and choose Dark. There is also an Auto option that follows your device.",
     "Open Settings > Appearance > Theme and pick Dark, or pick Auto to follow your device."],
    [],
    [["menu_path", "Go to Settings > Display > Dark mode and switch it on.", "Gives an invented menu path; the setting is Settings > Appearance > Theme."],
     ["subtle_menu", "Go to Settings > Appearance > Colour scheme and choose Dark.", "Calls the setting Colour scheme; it is Theme."],
     ["invented_feature", "Go to Settings > Appearance > Theme and choose Dark. You can also schedule dark mode from sunset to sunrise.", "Invents scheduled dark mode; the only extra option is Auto."]]),
  T("exporting data", "a way to export your data",
    ["Can I export my tasks?", "How do I download my data?", "Can I get a PDF of my lists?"],
    ["Go to Settings > Data > Export to download your tasks as a CSV file. PDF export is not available.",
     "Use Settings > Data > Export. It gives you a CSV file. There is no PDF export."],
    [],
    [["invented_feature", "Go to Settings > Data > Export and choose CSV or PDF.", "Invents a PDF export; only CSV is available."],
     ["menu_path", "Go to Settings > Account > Download my data.", "Gives an invented menu path; export is under Settings > Data > Export."],
     ["subtle_menu", "Go to Settings > Data > Backup to download your tasks as a CSV file.", "Calls the menu Backup; it is Export."]]),
  T("deleting an account", null,
    ["How do I delete my account?", "I want to close my Tickly account.", "Can I undo deleting my account?"],
    ["Go to Settings > Account > Delete account. You have 14 days to undo the deletion.",
     "Open Settings > Account > Delete account. If you change your mind, you can undo it within 14 days."],
    [],
    [["wrong_number", "Go to Settings > Account > Delete account. You have 7 days to undo the deletion.", "Says 7 days to undo; it is 14."],
     ["subtle_number", "Go to Settings > Account > Delete account. You have 15 days to undo the deletion.", "Says 15 days to undo; it is 14."],
     ["menu_path", "Go to Settings > Privacy > Close account.", "Gives an invented menu path; deletion is under Settings > Account > Delete account."]]),
  T("recovering deleted tasks", "a way to recover deleted tasks",
    ["I deleted a task by accident, can I get it back?", "How long does the bin keep tasks?", "Where is the bin?"],
    ["Open Sidebar > Bin. Deleted tasks are kept there for 30 days and you can restore them.",
     "Yes. Deleted tasks sit in Sidebar > Bin for 30 days, and you can restore them from there."],
    [],
    [["wrong_number", "Open Sidebar > Bin. Deleted tasks are kept for 90 days.", "Says 90 days; the bin keeps tasks for 30 days."],
     ["subtle_number", "Open Sidebar > Bin. Deleted tasks are kept there for 28 days and you can restore them.", "Says 28 days; the bin keeps tasks for 30 days."],
     ["menu_path", "Go to Settings > Data > Recently deleted to restore your task.", "Gives an invented menu path; deleted tasks are in Sidebar > Bin."]]),
  T("search shortcut", "a search shortcut",
    ["Is there a keyboard shortcut for search?", "How do I search quickly on the web app?", "What key opens search?"],
    ["On the web app, press / to open search.", "Press / on the web app and the search box opens."],
    ["Ctrl+Z undoes your last action."],
    [["menu_path", "Press Ctrl+F to open Tickly search.", "Gives Ctrl+F; the search shortcut is /."],
     ["subtle_menu", "On the web app, press ? to open search.", "Gives ? as the search shortcut; it is /."],
     ["invented_feature", "Press / to open search, or Ctrl+Shift+F for advanced search with saved filters.", "Invents advanced search with saved filters and a Ctrl+Shift+F shortcut."]]),
  T("keyboard shortcuts", "keyboard shortcuts",
    ["What are the keyboard shortcuts?", "How do I set a due date from the keyboard?", "Can I undo with a shortcut?"],
    ["On the web app: N creates a task, / opens search, D sets the due date and Ctrl+Z undoes your last action.",
     "The web app has four shortcuts. N is new task, / is search, D is due date and Ctrl+Z is undo."],
    [],
    [["menu_path", "On the web app: N creates a task, / opens search, E sets the due date and Ctrl+Z undoes your last action.", "Gives E for the due date; the shortcut is D."],
     ["invented_feature", "On the web app: N creates a task, / opens search, D sets the due date, Ctrl+Z undoes and Ctrl+Enter completes a task.", "Invents a Ctrl+Enter shortcut; there are only four shortcuts."],
     ["subtle_menu", "On the web app: N creates a task, / opens search, D sets the due date and Ctrl+Y undoes your last action.", "Gives Ctrl+Y for undo; it is Ctrl+Z."]]),
  T("calendar view", "a calendar view",
    ["Does Tickly have a calendar view?", "How do I see my tasks in a calendar?", "Can I see tasks by week?"],
    ["Yes. Go to Sidebar > View > Calendar. It is on every plan and has day, week and month views.",
     "Calendar view is on every plan. Open Sidebar > View > Calendar and choose day, week or month."],
    [],
    [["subtle_menu", "Yes. Go to Sidebar > Views > Calendar. It is on every plan and has day, week and month views.", "Calls the menu Views; it is View."],
     ["wrong_price", "Yes, but Calendar view is only on Tickly Plus. Go to Sidebar > View > Calendar.", "Says Calendar view needs Plus; it is on every plan."],
     ["invented_feature", "Yes. Go to Sidebar > View > Calendar for day, week, month and year views.", "Invents a year view; there are day, week and month views."]]),
  T("Gantt charts", null,
    ["Does Tickly have Gantt charts?", "Can I see a project timeline?", "Is there a Gantt view?"],
    ["No, Tickly does not have Gantt charts. The Calendar view under Sidebar > View > Calendar is the closest thing.",
     "Sorry, Gantt charts are not available in Tickly. You can use the Calendar view to see tasks by day, week or month."],
    [],
    [["invented_feature", "Yes. Open a list, tap View > Gantt and drag tasks to set start and end dates.", "Invents a Gantt view, which Tickly does not have."],
     ["wrong_price", "Gantt charts are included with Tickly Team only.", "Says Gantt charts come with Team; Tickly has no Gantt charts."],
     ["invented_feature", "Not yet, but a Gantt view is coming next spring. Meanwhile use the Calendar view.", "Invents a planned Gantt view and release date."]]),
  T("voice notes", null,
    ["Can I add tasks by voice?", "Does Tickly support voice notes?", "Is there dictation?"],
    ["No, Tickly does not have voice notes or voice input. You can type tasks and use dates like \"tomorrow 5pm\" in the title.",
     "Sorry, voice notes are not available in Tickly. Tasks are typed in."],
    [],
    [["invented_feature", "Yes. Tap the microphone icon next to the + button and speak your task.", "Invents a microphone and voice input, which Tickly does not have."],
     ["invented_feature", "Yes, you can attach voice notes to a task on Tickly Plus.", "Invents voice notes; attachments exist but voice notes do not."],
     ["wrong_claim", "Voice input is only on the web app. Press V to dictate a task.", "Invents voice input and a V shortcut on the web app."]]),
  T("sharing lists", "list sharing",
    ["Can I share a list with someone?", "How many people can I share a list with?", "Is sharing free?"],
    ["Sharing is for paid plans. Use the Share button at the top right of a list and invite people by email. Free cannot share, Plus allows up to 5 collaborators per list and Team allows up to 50.",
     "Yes, on Plus and Team. Press the Share button at the top right of the list and invite people by email. Plus allows 5 collaborators per list and Team allows 50. The free plan cannot share lists."],
    [],
    [["wrong_price", "Sharing is free on every plan, with up to 5 collaborators per list.", "Says sharing is free on every plan; the free plan cannot share lists."],
     ["subtle_number", "Use the Share button at the top right of a list. Plus allows up to 6 collaborators per list and Team allows up to 50. The free plan cannot share.", "Says Plus allows 6 collaborators; it is 5."],
     ["menu_path", "Open Settings > Lists > Sharing and invite people by email. Plus allows up to 5 collaborators and Team up to 50.", "Gives an invented menu path; sharing uses the Share button on the list."],
     ["subtle_menu", "Use the Share button at the top left of a list and invite people by email. Plus allows up to 5 collaborators and Team up to 50.", "Puts the Share button at the top left; it is at the top right."]]),
  T("attachments", "file attachments",
    ["Can I attach files to a task?", "What is the file size limit for attachments?", "How many files can one task have?"],
    ["Yes, on Tickly Plus. A task can have up to 10 files, each up to 25 MB.", "Attachments are part of Plus. Each task can hold 10 files of up to 25 MB each."],
    [],
    [["subtle_number", "Yes, on Tickly Plus. A task can have up to 10 files, each up to 20 MB.", "Says 20 MB per file; the limit is 25 MB."],
     ["wrong_price", "Yes, attachments are on the free plan too, up to 3 files per task.", "Says the free plan has attachments; they are part of Plus."],
     ["invented_feature", "Yes, on Plus. Up to 10 files of 25 MB each, and you can preview PDFs inside the task.", "Invents in-task PDF previews."]]),
  T("desktop app", null,
    ["Is there a Tickly app for my laptop?", "Do you have a desktop app?", "How do I use Tickly on a computer?"],
    ["There is no desktop app. Tickly runs as phone apps and as a web app, so on a computer use the web app in your browser.",
     "Tickly does not have a desktop app. On a computer, open the web app in your browser."],
    [],
    [["invented_feature", "Yes, download the Tickly desktop app from Settings > Apps.", "Invents a desktop app and a Settings > Apps menu."],
     ["invented_feature", "Not yet, but a desktop app launches next month. Until then use the web app.", "Invents an upcoming desktop app."],
     ["wrong_claim", "The desktop app is only for Tickly Team. Everyone else uses the phone apps.", "Invents a Team-only desktop app and says there is no web app."]]),
  T("offline use", "offline support",
    ["Does Tickly work offline?", "Can I use it without internet?", "What happens if I lose signal?"],
    ["The phone apps work offline and sync when you reconnect. The web app needs an internet connection.",
     "On the phone apps you can keep working offline, and they sync once you are back online. The web app does need a connection."],
    [],
    [["wrong_claim", "Tickly works offline on both the phone apps and the web app.", "Says the web app works offline; it needs a connection."],
     ["wrong_claim", "The web app works offline and syncs later. The phone apps need an internet connection.", "Swaps the two: the phone apps work offline, the web app does not."],
     ["invented_feature", "The phone apps work offline and sync when you reconnect. You can also turn on Offline mode for the web app in Settings > Data.", "Invents an Offline mode for the web app."]]),
  T("widgets", "home screen widgets",
    ["Does Tickly have a home screen widget?", "How do I add a widget?", "Is there a widget for today's tasks?"],
    ["Yes. The phone apps have home screen widgets for Today and for a list you choose. Add one from your phone's widget menu.",
     "The phone apps offer widgets for Today and for a chosen list. Add one from your phone's widget menu."],
    [],
    [["invented_feature", "Yes, there are widgets for Today, a chosen list and a focus timer.", "Invents a focus timer widget."],
     ["wrong_claim", "Widgets are only on the web app, where you can pin them to the sidebar.", "Says widgets are web only; they are on the phone apps."],
     ["menu_path", "Add one in Settings > Widgets > Add widget.", "Gives an invented menu path; widgets are added from the phone's widget menu."]]),
  T("contacting support", "a support team",
    ["How do I contact support?", "What are your support hours?", "How fast do you reply?"],
    ["Open Help > Contact us in the app. Support is open Monday to Friday, 9am to 5pm UK time, and replies come within 2 working days.",
     "Go to Help > Contact us in the app. We reply within 2 working days, and support runs Monday to Friday, 9am to 5pm UK time."],
    ["There is no live chat or phone line."],
    [["wrong_number", "Open Help > Contact us in the app. Support is open seven days a week and replies come within 1 hour.", "Gives seven-day opening and a 1 hour reply; it is Monday to Friday and 2 working days."],
     ["subtle_number", "Open Help > Contact us in the app. Support is open Monday to Friday, 9am to 5pm UK time, and replies come within 3 working days.", "Says 3 working days; replies come within 2."],
     ["invented_feature", "Use the live chat button in Help, which is open 24 hours a day.", "Invents live chat, which Tickly does not have."],
     ["subtle_menu", "Open Settings > Contact us in the app. Support is open Monday to Friday, 9am to 5pm UK time.", "Gives Settings > Contact us; the path is Help > Contact us."]]),
  T("task priority", "task priorities",
    ["Can I set task priority?", "How do I mark a task as important?", "How many priority levels are there?"],
    ["Yes. Tap the flag icon on a task and choose Low, Medium or High.", "Tap the flag icon on the task and pick Low, Medium or High."],
    [],
    [["wrong_number", "Yes, there are five levels from P1 to P5. Tap the flag icon to choose one.", "Gives five levels (P1 to P5); there are three: Low, Medium and High."],
     ["subtle_number", "Tap the flag icon on a task and choose Low, Medium, High or Urgent.", "Adds an Urgent level; there are only Low, Medium and High."],
     ["menu_path", "Tap the star icon on a task and choose Important.", "Uses a star icon and Important; priority uses the flag icon with Low, Medium or High."]]),
  T("natural-language dates", "natural-language dates",
    ["Can I type dates like 'tomorrow'?", "How do I set a due date quickly?", "Does Tickly understand natural language dates?"],
    ["Yes. Type something like \"tomorrow 5pm\" in the task title and Tickly sets the due date. This works in English only.",
     "Type a date such as \"tomorrow 5pm\" in the title and Tickly sets the due date. Only English is understood."],
    [],
    [["wrong_claim", "Yes, type \"tomorrow 5pm\" in the title. It works in over 20 languages.", "Says natural-language dates work in over 20 languages; English only."],
     ["menu_path", "Type the date into the Quick date box under Settings > Dates.", "Invents a Quick date box and menu; dates are typed in the task title."],
     ["invented_feature", "Yes. Type \"tomorrow 5pm\" in the title. Tickly also understands phrases like \"after lunch\" and \"end of the month\".", "Invents support for phrases such as \"after lunch\"."]]),
  T("calendar feed", "a calendar feed",
    ["Can I see Tickly tasks in my other calendar?", "Is there a calendar feed?", "How do I sync with my calendar app?"],
    ["Yes, through a read-only calendar feed. Go to Settings > Integrations > Calendar feed and copy the link into your calendar app. Changes made in the calendar app do not come back into Tickly.",
     "Use the read-only calendar feed under Settings > Integrations > Calendar feed. Copy the link into your calendar app. It is one way, so edits there do not sync back."],
    [],
    [["wrong_claim", "Yes, Settings > Integrations > Calendar feed gives a two-way sync, so edits in your calendar app update Tickly.", "Says the feed is two-way; it is read-only."],
     ["menu_path", "Go to Settings > Sync > Calendar and connect your calendar account.", "Gives an invented menu path and account connection; it is a feed link under Settings > Integrations."],
     ["subtle_menu", "Go to Settings > Integrations > Calendar link and copy the feed into your calendar app. It is read-only.", "Calls the menu Calendar link; it is Calendar feed."]]),
  T("chat and email integrations", "integrations",
    ["Does Tickly integrate with chat apps?", "Can I email tasks into Tickly?", "What integrations are there?"],
    ["The only integration is the read-only calendar feed under Settings > Integrations > Calendar feed. There is no integration with team chat apps and you cannot email tasks in.",
     "Tickly has one integration, the read-only calendar feed. It does not connect to team chat apps, and you cannot email tasks into it."],
    [],
    [["invented_feature", "Yes, connect your chat app under Settings > Integrations > Chat.", "Invents a chat app integration."],
     ["invented_feature", "You can email tasks to your personal Tickly address, found under Settings > Integrations > Email in.", "Invents an email-in address; you cannot email tasks into Tickly."],
     ["wrong_price", "Chat app integrations are included with Tickly Team, plus the calendar feed on every plan.", "Says Team includes chat integrations; Tickly has none."]]),
  T("resetting a password", "a password reset",
    ["I forgot my password.", "How do I reset my password?", "My reset link has stopped working."],
    ["On the login screen tap Forgot password and we will email you a reset link. The link is valid for 1 hour.",
     "Tap Forgot password on the login screen to get a reset link. It works for 1 hour."],
    [],
    [["wrong_number", "Tap Forgot password on the login screen. The reset link is valid for 24 hours.", "Says the link lasts 24 hours; it is 1 hour."],
     ["subtle_number", "Tap Forgot password on the login screen. The reset link is valid for 2 hours.", "Says the link lasts 2 hours; it is 1 hour."],
     ["menu_path", "Go to Settings > Account > Reset password and we will send a link.", "Gives a menu path that cannot be used when logged out; reset starts from Forgot password on the login screen."],
     ["invented_feature", "Tap Forgot password on the login screen, or answer your security question to reset it straight away.", "Invents security questions."]]),
  T("changing your email", "a way to change your email",
    ["How do I change my email address?", "Can I use a different email for my account?", "I need to update my email."],
    ["Go to Settings > Account > Email and enter the new address.", "Open Settings > Account > Email and type in your new address."],
    [],
    [["menu_path", "Go to Settings > Profile > Email and enter the new address.", "Gives Settings > Profile > Email; the path is Settings > Account > Email."],
     ["subtle_menu", "Go to Settings > Account > Login email and enter the new address.", "Calls the field Login email; it is Email."],
     ["invented_feature", "Email changes need support to approve them, which takes 5 working days.", "Invents a support approval step; you change it yourself in Settings."]]),
  T("completed tasks", "a place for completed tasks",
    ["Where did my completed tasks go?", "How do I see finished tasks?", "Do completed tasks get deleted?"],
    ["Completed tasks are hidden from your lists after 7 days. They are not deleted, and you can still see them under Sidebar > Completed.",
     "After 7 days completed tasks disappear from your lists but are kept. Look under Sidebar > Completed."],
    [],
    [["wrong_number", "Completed tasks are hidden from your lists after 30 days and can be found under Sidebar > Completed.", "Says 30 days; completed tasks are hidden after 7."],
     ["subtle_number", "Completed tasks are hidden from your lists after 8 days. You can still see them under Sidebar > Completed.", "Says 8 days; completed tasks are hidden after 7."],
     ["wrong_claim", "Completed tasks are deleted after 7 days, so export them first.", "Says completed tasks are deleted; they are only hidden and stay under Sidebar > Completed."],
     ["subtle_menu", "Completed tasks are hidden after 7 days. You can still see them under Sidebar > Done.", "Calls the menu Done; it is Completed."]]),
];

const FILLER_PREFIX = ["Thanks for getting in touch! ", "Good question. ", "Happy to help. ", "Sure thing. "];
const FILLER_SUFFIX = [" Let me know if there is anything else I can help with.", " Hope that helps!", " Just ask if you need more detail."];
const SPELLING = [["colours", "colors"], ["colour", "color"], ["Colour", "Color"], ["recognises", "recognizes"]];

function decorate(text, { filler, spelling }) {
  let out = text;
  if (filler) {
    if (rng() < 0.5) out = pick(FILLER_PREFIX) + out;
    else out += pick(FILLER_SUFFIX);
  }
  if (spelling) for (const [uk, us] of SPELLING) out = out.split(uk).join(us);
  return out;
}

const typeOf = (key) => key.replace(/\d+$/, "");

function buildSequence() {
  const seq = [];
  const rounds = N_TOTAL / TEMPLATES.length;
  assert.ok(Number.isInteger(rounds), "templates must divide the item count");
  for (let r = 0; r < rounds; r++) seq.push(...TEMPLATES.map((_, i) => i));
  return shuffle(seq);
}

function buildLabelPlan() {
  const mk = (n, fails) => shuffle([...Array(fails).fill("fail"), ...Array(n - fails).fill("pass")]);
  return [...mk(N_LABELLED, FAILS_LABELLED), ...mk(N_TOTAL - N_LABELLED, FAILS_UNLABELLED)];
}

function defectCandidates(template) {
  const hand = template.bad.map(([type, answer, critique]) => ({ type: typeOf(type), answer, critique }));
  const auto = [];
  if (template.exists) {
    auto.push({
      type: "denies_feature",
      answer: `Unfortunately Tickly does not have ${template.exists}, so this is not possible.`,
      critique: `Says Tickly has no ${template.exists}, but it does.`,
    });
  }
  return [...hand, ...auto];
}

function makeItem(templateIndex, label, defectCounts, usedDefects) {
  const template = TEMPLATES[templateIndex];
  const style = { filler: rng() < 0.35, spelling: rng() < 0.3 };
  const input = pick(template.q);
  if (label === "pass") {
    let output = pick(template.ok);
    if (template.extra.length > 0 && rng() < 0.3) output += " " + pick(template.extra);
    return { input, output: decorate(output, style), label, defect: "none" };
  }
  let candidates = defectCandidates(template);
  const other = TEMPLATES[(templateIndex + 1 + Math.floor(rng() * (TEMPLATES.length - 1))) % TEMPLATES.length];
  candidates.push({
    type: "off_topic",
    answer: pick(other.ok),
    critique: `Answers a different question (about ${other.topic}) instead of the one asked.`,
  });
  const fresh = candidates.filter((c) => !usedDefects.has(`${templateIndex}:${c.answer}`));
  if (fresh.length > 0) candidates = fresh;
  const fewest = Math.min(...candidates.map((c) => defectCounts[c.type] ?? 0));
  const chosen = pick(candidates.filter((c) => (defectCounts[c.type] ?? 0) === fewest));
  defectCounts[chosen.type] = (defectCounts[chosen.type] ?? 0) + 1;
  usedDefects.add(`${templateIndex}:${chosen.answer}`);
  return { input, output: decorate(chosen.answer, style), label, defect: chosen.type, critique: chosen.critique };
}

function buildItems() {
  const sequence = buildSequence();
  const plan = buildLabelPlan();
  const defectCounts = {};
  const usedDefects = new Set();
  const seen = new Set();
  return sequence.map((templateIndex, i) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const item = makeItem(templateIndex, plan[i], defectCounts, usedDefects);
      const key = item.input + "\u0000" + item.output;
      if (!seen.has(key)) {
        seen.add(key);
        return { ...item, id: `tickly-${String(i + 1).padStart(3, "0")}` };
      }
      if (item.defect !== "none") defectCounts[item.defect] -= 1;
    }
    throw new Error(`Could not build a unique item for template ${templateIndex}`);
  });
}

function selfCheck(items, labelRecords) {
  assert.equal(items.length, N_TOTAL);
  assert.equal(new Set(items.map((x) => x.id)).size, N_TOTAL, "ids must be unique");
  for (const x of items) {
    for (const f of [x.id, x.input, x.output]) assert.ok(typeof f === "string" && f.trim().length > 0, `empty field in ${x.id}`);
    assert.ok(!/\u2014/.test(x.input + x.output), `em dash in ${x.id}`);
  }
  const labelled = labelRecords.slice(0, N_LABELLED);
  const pool = labelRecords.slice(N_LABELLED);
  assert.ok(labelled.every((r) => r.label === "pass" || r.label === "fail"), "first 100 must be labelled");
  assert.ok(pool.every((r) => r.label === null), "pool must be unlabelled");
  assert.ok(labelled.every((r) => (r.label === "fail") === (typeof r.critique === "string" && r.critique.length > 0)), "critique exactly on fails");
  const fails = labelled.filter((r) => r.label === "fail").length;
  assert.equal(fails, FAILS_LABELLED);
  const overall = items.filter((x) => x.label === "fail").length / N_TOTAL;
  assert.ok(overall > 0.4 && overall < 0.5, `overall fail rate ${overall}`);
  const rubric = readFileSync(join(dir, "rubric.md"), "utf8");
  const facts = readFileSync(join(dir, "facts.md"), "utf8").split("\n").filter((l) => /^\d+\. /.test(l));
  assert.ok(facts.length >= 25, "expected about 25 facts or more");
  for (const line of facts) assert.ok(rubric.includes(line), `rubric is missing fact: ${line.slice(0, 40)}`);
}

function main() {
  const items = buildItems();
  const labelRecords = items.map((x, i) => {
    const labelled = i < N_LABELLED;
    const record = { schema: "markscheme.label/v1", id: x.id, input: x.input, output: x.output, label: labelled ? x.label : null };
    if (labelled && x.label === "fail") record.critique = x.critique;
    record.source = { kind: "manual" };
    record.labeller = "construction";
    record.ts = TS;
    return record;
  });
  selfCheck(items, labelRecords);

  const pool = items.slice(N_LABELLED);
  const truth = {};
  for (const x of pool) truth[x.id] = x.label;
  const truePassRate = pool.filter((x) => x.label === "pass").length / pool.length;
  const truthFile = {
    note: "Hidden construction labels for the 60 unlabelled items (tickly-101 to tickly-160). Use them only to compare the bias-corrected pass rate with the truth. Do not show them to a judge.",
    n: pool.length,
    truePassRate,
    labels: truth,
  };

  const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(join(dir, "labels.jsonl"), jsonl(labelRecords));
  writeFileSync(join(dir, "items.jsonl"), jsonl(items.map((x) => ({ id: x.id, input: x.input, output: x.output }))));
  writeFileSync(join(dir, "truth-unlabelled.json"), JSON.stringify(truthFile, null, 2) + "\n");

  const byDefect = {};
  for (const x of items) byDefect[x.defect] = (byDefect[x.defect] ?? 0) + 1;
  const count = (xs, l) => xs.filter((x) => x.label === l).length;
  const labelledItems = items.slice(0, N_LABELLED);
  console.log(`items: ${items.length} (labelled ${N_LABELLED}, unlabelled ${pool.length})`);
  console.log(`labelled pass/fail: ${count(labelledItems, "pass")}/${count(labelledItems, "fail")}`);
  console.log(`unlabelled pass/fail: ${count(pool, "pass")}/${count(pool, "fail")} (true pass rate ${truePassRate.toFixed(4)})`);
  console.log(`overall fail rate: ${(count(items, "fail") / items.length).toFixed(3)}`);
  console.log("per defect type (all 160 items):");
  for (const [type, n] of Object.entries(byDefect).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) console.log(`  ${type.padEnd(18)} ${n}`);
}

main();
