<p align="center"><img src="icon.svg" alt="Attendance Tracker app icon" width="88" height="88" /></p>
<h1 align="center">Attendance Tracker</h1>
<p align="center"><strong>Know where you stand. Plan what comes next.</strong></p>
<p align="center">Track daily classes, bunk buffers, streaks, missed-topic notes, and exam countdowns in one offline-ready PWA—synced across your devices.</p>

<p align="center">
  <a href="https://coder-2419.github.io/Attendance-tracker/"><strong>🚀 Launch Live App →</strong></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/PWA-Offline%20Ready-10b981?style=flat-square" alt="Offline Ready PWA" />
  <img src="https://img.shields.io/badge/Sync-Firebase%20Firestore-3b82f6?style=flat-square" alt="Firebase Sync" />
  <img src="https://img.shields.io/badge/Theme-Light%20%26%20Grayscale%20Dark-18181b?style=flat-square" alt="Light and Dark Theme" />
  <img src="https://img.shields.io/badge/Semesters-1%20to%208%20Isolated-6366f1?style=flat-square" alt="Multi Semester" />
</p>

---

## Why Attendance Tracker?

Attendance Tracker turns scattered timetable screenshots and mental math into a clear daily dashboard—helping you protect your attendance target without guessing.

### 📊 Attendance Clarity & Analytics
- **Live Bunk Buffer & Recovery Meter:** See exact attendance percentages per course and overall, plus how many classes you can safely skip—or must attend consecutively—to stay above your target %.
- **Consistency Heatmap & Streaks:** GitHub-style semester attendance grid showing full, partial, missed, and holiday days alongside your current streak, best streak, and tap-for-details day summaries.
- **📅 Weekly Bunk Planner:** Preview skipping entire days or individual class slots across the week and see projected percentages for every affected subject before you miss a class.
- **What‑If Simulator:** Test future attend/miss scenarios for any course without touching saved attendance.
- **One-Click Exports:** Download **Excel / CSV** spreadsheets or print a clean **Attendance Report PDF**.

### 🗓️ Smart Daily Timetable & Past-Day Editing
- **Room & Professor Tags:** Store room numbers and faculty names on each slot so your timetable doubles as a complete daily class schedule.
- **Mark Any Date:** Use the Timetable date picker to jump to **any previous or chosen day** and update **Present**, **Absent**, **Cancelled**, **✓ Mark all present**, **Holiday**, or class notes.
- **Auto-Absent Protection & Stop Marking:** Unmarked classes automatically record absent after their slot ends; pause or resume attendance marking per semester anytime with **Stop / Start Marking Attendance**.
- **Inline Timetable Builder:** Tap **Create Timetable** on the homepage (or the **✏️** icon on Timetable) to add classes, timings, rooms, and professors across the week.

### 📝 Missed-Topic Notes & Exam Countdown
- **Per-Slot Class Notes:** Jot down reminders like *"Missed: Unit 3 notes from Alex"* right on any class slot and review them anytime via each course's **📝 Notes** chip.
- **Upcoming Exam Countdown:** Automatically highlights your nearest upcoming Exam or Assignment from Events on the homepage.

### 🎟️ Events, Notifications & Offline PWA
- **Synced Events Tab:** Manage Exams, Assignments, Fests, Holidays, Personal, and Club events with category/status filters, date sorting, and real-time Cloud Firestore sync.
- **Smart Reminders:** Optional browser notifications 10 minutes before class, before unmarked slots finalize, and daily low-attendance alerts.
- **Offline-First & Fullscreen Mobile PWA:** Built with a Service Worker (`sw.js`) and fullscreen manifest so it opens fast even inside low-signal lecture halls.

### 🎓 Multi-Semester Isolation & Profile Hub
- **Homepage Semester Switcher (`Semester 1`–`Semester 8`):** Switch semesters directly from the homepage—each with its own isolated courses, timetable, calendar, target, notes, holidays, and marking status.
- **Share Timetable (`TT-XXXX`):** Generate a short code to share your weekly schedule with classmates to merge or replace.
- **Custom Profile & Grayscale Dark Mode:** Dedicated responsive Settings page with custom profile photo upload + Instagram-style pan/zoom positioning, plus Light and true grayscale Dark themes.

---

## Get Started

1. **[Open Attendance Tracker](https://coder-2419.github.io/Attendance-tracker/)** and sign in with Google or email.
2. Tap **Create Timetable** on the homepage to set up your weekly classes, rooms, and professors.
3. Open **Settings** to set your **Target Attendance %**, **Academic Calendar** semester dates, and optional **Notifications**.
4. Mark daily classes as you go—or pick any past date in **Timetable** to update earlier attendance.

---

## Built With

- **Frontend:** Vanilla HTML5, CSS3 (Light & Grayscale Dark themes, responsive mobile/desktop), JavaScript
- **Offline & PWA:** Web App Manifest (`manifest.json`) + Service Worker (`sw.js`)
- **Backend & Sync:** Firebase Authentication & Cloud Firestore

---

<p align="center">Built by <a href="https://github.com/coder-2419"><strong>@coder-2419</strong></a></p>
