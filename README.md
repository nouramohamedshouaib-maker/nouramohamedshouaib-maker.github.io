# Munjiz Pro (`munjiz.github.io`)

نظام إنتاجية وتنظيم وقت متكامل ثنائي اللغة (عربي / English) يعمل كتطبيق ويب تقدمي (PWA) مع مزامنة متعددة الطبقات (محلي + القرص + Google Drive).

## Files Architecture
- `index.html`: App shell, bilingual UI views, modals, and core task/GTD/Matrix/Habits/Timer controllers.
- `munjiz-engine.js`: Pure domain models, calendar-accurate habit tracking, Smart NLP quick-add parser, recurring tasks, schedule conflict & gap analyzer, OKR progress calculator, deterministic sync signature, and tombstone-aware 2-way smart merge.
- `munjiz-sync.js`: IndexedDB/localStorage/Disk File Handle persistence, BroadcastChannel real-time tab sync, Google Drive OAuth2 + silent renewal + offline queue, and Pomodoro/focus timer recovery engine.
- `munjiz-pro.js`: Projects & Milestones, Kanban Board (drag & drop), 7-Day Weekly Planner, Goals & OKRs, SVG Analytics & 28-day Heatmap, Daily Shutdown Ritual, Command Palette (`Ctrl+K`), and Undo system.
- `sw.js`: Clean offline-first Service Worker (`munjiz-pwa-v16`).
- `manifest.json` & `icon.svg`: PWA metadata and icons.
- `tests/run_tests.js`: Automated Node.js test suite verifying core logic, sync, merge, tombstones, recurrence, NLP, and OKRs.
