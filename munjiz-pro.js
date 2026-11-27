/* ==========================================================================
 * MUNJIZ PRO MODULES (munjiz-pro.js)
 * - Projects & Milestones Workspace
 * - Kanban Board (Drag & Drop + Touch Friendly)
 * - 7-Day Weekly Planner (Drag & Drop Rescheduling)
 * - Goals & OKRs with Key Result Auto-Tracking & Check-Ins
 * - SVG Analytics Dashboard & 28-Day Habit Heatmap
 * - Daily Shutdown Ritual + Global Command Palette (Ctrl+K) + Undo System
 * ========================================================================== */
(function (root) {
  'use strict';

  const E = root.MunjizEngine;
  if (!E) return;

  let undoStack = [];
  let cmdSelectedIndex = 0;
  let cmdFilteredActions = [];
  let draggedTaskId = null;

  function tr(arText, enText) {
    return (root.state && root.state.lang === 'en') ? enText : arText;
  }

  function recordDeletionTombstone(id, kind) {
    if (!root.state || !id) return;
    if (!Array.isArray(root.state.deletedItems)) root.state.deletedItems = [];
    root.state.deletedItems.push({ id, kind, deletedAt: Date.now() });
    root.state.deletedItems = E.pruneTombstones(root.state.deletedItems);
  }

  function pushUndo(labelAr, labelEn, restoreFn) {
    const token = E.uid('undo');
    undoStack.unshift({ token, restoreFn });
    if (undoStack.length > 10) undoStack.pop();

    const container = document.getElementById('toastContainer');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'pointer-events-auto px-4 py-3 rounded-2xl border bg-slate-900 text-white border-blue-500/40 shadow-2xl text-xs sm:text-sm font-bold flex items-center justify-between gap-3 transition-all duration-300';
    el.innerHTML = `
      <span class="bidi-aware">${E.escapeHtml(tr(labelAr, labelEn))}</span>
      <button type="button" data-undo-token="${token}" class="px-3 py-1 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-extrabold shrink-0 transition">${E.escapeHtml(tr('تراجع ↩', 'Undo ↩'))}</button>
    `;
    const btn = el.querySelector('[data-undo-token]');
    if (btn) {
      btn.addEventListener('click', () => {
        const idx = undoStack.findIndex((u) => u.token === token);
        if (idx !== -1) {
          const entry = undoStack.splice(idx, 1)[0];
          entry.restoreFn();
          el.remove();
        }
      });
    }
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 300);
    }, 6000);
  }

  function getLocalizedField(obj, baseKey) {
    if (!obj) return '';
    const isEn = root.state && root.state.lang === 'en';
    if (isEn && obj[baseKey + 'En'] && !/[\u0600-\u06FF]/.test(obj[baseKey + 'En'])) return obj[baseKey + 'En'];
    if (!isEn && obj[baseKey + 'Ar']) return obj[baseKey + 'Ar'];
    return obj[baseKey] || obj[baseKey + 'Ar'] || obj[baseKey + 'En'] || '';
  }

  function getProjectName(proj) {
    return getLocalizedField(proj, 'name');
  }

  function getGoalTitle(goal) {
    return getLocalizedField(goal, 'title');
  }

  function getPriorityBadge(priority) {
    const p = priority || 'p2';
    const map = {
      p1: { label: tr('P1 حرج', 'P1 Urgent'), cls: 'bg-rose-500/15 text-rose-500 border-rose-500/30' },
      p2: { label: tr('P2 هام', 'P2 High'), cls: 'bg-blue-500/15 text-blue-500 border-blue-500/30' },
      p3: { label: tr('P3 متوسط', 'P3 Medium'), cls: 'bg-amber-500/15 text-amber-500 border-amber-500/30' },
      p4: { label: tr('P4 منخفض', 'P4 Low'), cls: 'bg-slate-500/15 text-slate-400 border-slate-500/30' }
    };
    return map[p] || map.p2;
  }

  /* ========================================================================
   * 1. KANBAN BOARD & WEEKLY PLANNER (INSIDE WORKSPACE)
   * ======================================================================== */
  function renderKanbanBoard(filteredTasks) {
    const container = document.getElementById('kanbanBoardContainer');
    if (!container || !root.state) return;

    const tasks = Array.isArray(filteredTasks) ? filteredTasks : root.state.tasks;
    const columns = [
      { key: 'backlog', ar: '📥 قائمة الانتظار', en: '📥 Backlog', border: 'border-slate-300 dark:border-slate-700', dot: 'bg-slate-400' },
      { key: 'todo', ar: '📌 للتنفيذ', en: '📌 To Do', border: 'border-blue-500/35', dot: 'bg-blue-500' },
      { key: 'in_progress', ar: '⚡ قيد التنفيذ', en: '⚡ In Progress', border: 'border-amber-500/40', dot: 'bg-amber-500' },
      { key: 'review', ar: '🔍 مراجعة / انتظار', en: '🔍 Review / Waiting', border: 'border-indigo-500/35', dot: 'bg-indigo-500' },
      { key: 'done', ar: '✅ مكتمل', en: '✅ Done', border: 'border-emerald-500/40', dot: 'bg-emerald-500' }
    ];

    container.innerHTML = columns.map((col) => {
      const colTasks = tasks.filter((t) => {
        const st = t.completed ? 'done' : (t.kanbanStatus || 'todo');
        return st === col.key;
      });
      const cardsHtml = colTasks.length === 0
        ? `<div class="text-center py-8 text-xs text-slate-400 border border-dashed border-slate-200 dark:border-[#1e293b] rounded-2xl">${E.escapeHtml(tr('اسحب مهمة إلى هنا', 'Drop task here'))}</div>`
        : colTasks.map((t) => {
            const pBadge = getPriorityBadge(t.priority);
            const proj = (root.state.projects || []).find((p) => p.id === t.projectId);
            const blocked = E.isTaskBlocked(t, root.state.tasks);
            const subs = t.subtasks || [];
            const subDone = subs.filter((s) => s.done).length;
            return `
              <div draggable="true" data-kanban-task-id="${t.id}" class="kanban-card task-card-opt cursor-grab active:cursor-grabbing p-4 rounded-2xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b] hover:border-blue-500/50 shadow-sm space-y-2.5">
                <div class="flex items-start justify-between gap-2">
                  <div class="flex items-start gap-2 min-w-0">
                    <input type="checkbox" ${t.completed ? 'checked' : ''} data-action="toggle-complete" data-task-id="${t.id}" class="mt-1 w-4 h-4 rounded accent-blue-600 cursor-pointer shrink-0" />
                    <span dir="auto" class="bidi-aware text-sm sm:text-base font-extrabold leading-snug ${t.completed ? 'line-through text-slate-400' : 'text-slate-900 dark:text-white'}">${E.escapeHtml(root.getTaskTitle(t))}</span>
                  </div>
                  <button type="button" data-action="edit-task" data-task-id="${t.id}" class="text-sm text-slate-400 hover:text-blue-500 px-1.5" title="${E.escapeHtml(tr('تعديل', 'Edit'))}">✎</button>
                </div>
                <div class="flex flex-wrap items-center gap-1.5 text-xs">
                  <span class="px-2 py-0.5 rounded-full border font-bold ${pBadge.cls}">${E.escapeHtml(pBadge.label)}</span>
                  ${proj ? `<span class="px-2 py-0.5 rounded-full font-bold bg-slate-100 dark:bg-[#131c31] text-slate-700 dark:text-slate-300">${E.escapeHtml(proj.icon || '📁')} ${E.escapeHtml(getProjectName(proj))}</span>` : ''}
                  ${blocked ? `<span class="px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-500 font-bold">🔒 ${E.escapeHtml(tr('معلقة', 'Blocked'))}</span>` : ''}
                  ${t.recurrence && t.recurrence !== 'none' ? `<span class="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-500 font-bold">🔁</span>` : ''}
                </div>
                <div class="flex items-center justify-between gap-2 pt-1 border-t border-slate-100 dark:border-[#1e293b] text-xs text-slate-500">
                  <div class="flex items-center gap-2">
                    ${t.dueDate ? `<span>📅 ${E.escapeHtml(t.dueDate)}</span>` : ''}
                    ${subs.length > 0 ? `<span>☑️ ${subDone}/${subs.length}</span>` : ''}
                  </div>
                  <div class="flex items-center gap-1">
                    <select data-action="move-kanban" data-task-id="${t.id}" class="bg-slate-50 dark:bg-[#131c31] text-xs font-bold px-1.5 py-1 rounded-lg border border-slate-200 dark:border-[#1e293b]">
                      ${columns.map((opt) => `<option value="${opt.key}" ${opt.key === col.key ? 'selected' : ''}>${E.escapeHtml(tr(opt.ar, opt.en))}</option>`).join('')}
                    </select>
                    <button type="button" data-action="focus-task" data-task-id="${t.id}" class="px-2 py-1 rounded-lg bg-blue-600/15 text-blue-600 dark:text-blue-400 hover:bg-blue-600 hover:text-white font-extrabold transition">▶</button>
                  </div>
                </div>
              </div>
            `;
          }).join('');

      return `
        <div data-kanban-col="${col.key}" class="kanban-col flex flex-col bg-slate-50/90 dark:bg-[#131c31]/70 border-t-4 ${col.border} rounded-3xl p-4 min-h-[420px] space-y-3 transition">
          <div class="flex items-center justify-between pb-2 border-b border-slate-200/70 dark:border-[#1e293b]">
            <div class="flex items-center gap-2">
              <span class="w-2.5 h-2.5 rounded-full ${col.dot}"></span>
              <h4 class="font-extrabold text-xs sm:text-sm text-slate-900 dark:text-white">${E.escapeHtml(tr(col.ar, col.en))}</h4>
            </div>
            <span class="px-2 py-0.5 rounded-full text-xs font-extrabold bg-white dark:bg-[#0e1525] text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-[#1e293b]">${colTasks.length}</span>
          </div>
          <div class="space-y-3 flex-1">${cardsHtml}</div>
        </div>
      `;
    }).join('');

    bindKanbanEvents(container);
  }

  function bindKanbanEvents(container) {
    if (container.dataset.delegatedBound === '1') return;
    container.dataset.delegatedBound = '1';

    container.addEventListener('dragstart', (ev) => {
      const card = ev.target && ev.target.closest ? ev.target.closest('[data-kanban-task-id]') : null;
      if (!card) return;
      draggedTaskId = card.getAttribute('data-kanban-task-id');
      if (ev.dataTransfer) ev.dataTransfer.setData('text/plain', draggedTaskId);
      card.classList.add('opacity-60');
    });
    container.addEventListener('dragend', (ev) => {
      const card = ev.target && ev.target.closest ? ev.target.closest('[data-kanban-task-id]') : null;
      draggedTaskId = null;
      if (card) card.classList.remove('opacity-60');
    });
    container.addEventListener('dragover', (ev) => {
      const colEl = ev.target && ev.target.closest ? ev.target.closest('[data-kanban-col]') : null;
      if (!colEl) return;
      ev.preventDefault();
      colEl.classList.add('ring-2', 'ring-blue-500/50');
    });
    container.addEventListener('dragleave', (ev) => {
      const colEl = ev.target && ev.target.closest ? ev.target.closest('[data-kanban-col]') : null;
      if (colEl && !colEl.contains(ev.relatedTarget)) {
        colEl.classList.remove('ring-2', 'ring-blue-500/50');
      }
    });
    container.addEventListener('drop', (ev) => {
      const colEl = ev.target && ev.target.closest ? ev.target.closest('[data-kanban-col]') : null;
      if (!colEl) return;
      ev.preventDefault();
      colEl.classList.remove('ring-2', 'ring-blue-500/50');
      const id = draggedTaskId || (ev.dataTransfer && ev.dataTransfer.getData('text/plain'));
      const newStatus = colEl.getAttribute('data-kanban-col');
      if (id && newStatus) moveTaskKanbanStatus(id, newStatus);
    });
    container.addEventListener('click', (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (!el) return;
      const action = el.getAttribute('data-action');
      const taskId = el.getAttribute('data-task-id');
      if (action === 'edit-task') root.openTaskModal(taskId);
      else if (action === 'focus-task') root.focusOnTask(taskId);
    });
    container.addEventListener('change', (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
      if (!el) return;
      const action = el.getAttribute('data-action');
      const taskId = el.getAttribute('data-task-id');
      if (action === 'toggle-complete') root.toggleTaskComplete(taskId);
      else if (action === 'move-kanban') moveTaskKanbanStatus(taskId, el.value);
    });
  }

  function moveTaskKanbanStatus(taskId, newStatus) {
    if (!root.state) return;
    const t = root.state.tasks.find((x) => x.id === taskId);
    if (!t) return;
    const wasCompleted = t.completed;
    t.kanbanStatus = newStatus;
    t.updatedAt = Date.now();
    if (newStatus === 'done' && !wasCompleted) {
      root.toggleTaskComplete(taskId);
      return;
    }
    if (newStatus !== 'done' && wasCompleted) {
      t.completed = false;
      t.completedAt = null;
    }
    if (newStatus === 'review' && t.gtdList === 'next') t.gtdList = 'waiting';
    if (newStatus === 'todo' && t.gtdList === 'inbox') t.gtdList = 'next';
    root.renderApp();
    if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
    else root.saveState();
  }

  function renderWeeklyPlanner() {
    const container = document.getElementById('weeklyPlannerContainer');
    if (!container || !root.state) return;

    const isAr = root.state.lang !== 'en';
    const offset = Number(root.state.weeklyPlannerOffset || 0);
    const todayIso = E.getLocalIsoDate();
    const weekDays = E.getWeekDatesIso(offset, isAr);

    const dayNamesAr = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
    const dayNamesEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    const unscheduled = root.state.tasks.filter((t) => !t.dueDate && !t.completed);

    const headerHtml = `
      <div class="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-[#1e293b]">
        <div>
          <h3 class="font-extrabold text-base sm:text-lg text-slate-900 dark:text-white flex items-center gap-2">📅 ${E.escapeHtml(tr('المخطط الأسبوعي (اسحب وأفلت للجدولة)', 'Weekly Planner (Drag & Drop to Schedule)'))}</h3>
          <p class="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">${E.escapeHtml(weekDays[0])} → ${E.escapeHtml(weekDays[6])}</p>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" id="btnWeekPrev" class="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-[#131c31] text-xs sm:text-sm font-bold hover:bg-blue-600 hover:text-white transition">◀ ${E.escapeHtml(tr('السابق', 'Prev'))}</button>
          <button type="button" id="btnWeekToday" class="px-3 py-1.5 rounded-xl bg-blue-600/15 text-blue-600 dark:text-blue-400 text-xs sm:text-sm font-extrabold hover:bg-blue-600 hover:text-white transition">${E.escapeHtml(tr('هذا الأسبوع', 'This Week'))}</button>
          <button type="button" id="btnWeekNext" class="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-[#131c31] text-xs sm:text-sm font-bold hover:bg-blue-600 hover:text-white transition">${E.escapeHtml(tr('التالي', 'Next'))} ▶</button>
        </div>
      </div>
    `;

    const unscheduledHtml = unscheduled.length > 0 ? `
      <div class="p-3.5 rounded-2xl bg-slate-50 dark:bg-[#131c31]/80 border border-slate-200/80 dark:border-[#1e293b]">
        <div class="text-xs sm:text-sm font-extrabold text-slate-600 dark:text-slate-300 mb-2">📌 ${E.escapeHtml(tr('مهام بدون تاريخ محدد (اسحبها لأي يوم):', 'Unscheduled Tasks (Drag to any day):'))}</div>
        <div class="flex flex-wrap gap-2">
          ${unscheduled.slice(0, 12).map((t) => `
            <div draggable="true" data-week-task-id="${t.id}" class="cursor-grab px-3 py-1.5 rounded-xl bg-white dark:bg-[#0e1525] border border-slate-200 dark:border-[#1e293b] text-xs sm:text-sm font-bold flex items-center gap-2 hover:border-blue-500 transition">
              <span class="w-2 h-2 rounded-full" style="background:${E.escapeHtml(t.color || '#2563eb')}"></span>
              <span class="truncate max-w-[180px]">${E.escapeHtml(root.getTaskTitle(t))}</span>
              <button type="button" data-schedule-today="${t.id}" class="text-xs px-2 py-0.5 rounded bg-blue-500/15 text-blue-500 font-extrabold" title="${E.escapeHtml(tr('جدولة اليوم', 'Schedule Today'))}">+${E.escapeHtml(tr('اليوم', 'Today'))}</button>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';

    const gridHtml = `
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-3">
        ${weekDays.map((iso) => {
          const d = E.parseIsoDateLocal(iso);
          const dayName = isAr ? dayNamesAr[d.getDay()] : dayNamesEn[d.getDay()];
          const isToday = iso === todayIso;
          const dayTasks = root.state.tasks
            .filter((t) => t.dueDate === iso)
            .sort((a, b) => (a.startTime || '09:00').localeCompare(b.startTime || '09:00'));
          const totalMins = dayTasks.reduce((s, t) => s + (Number(t.durationMins) || 30), 0);

          return `
            <div data-week-day="${iso}" class="rounded-2xl p-3 border flex flex-col min-h-[260px] transition ${
              isToday
                ? 'bg-blue-600/10 border-blue-500/60 shadow-sm'
                : 'bg-slate-50/80 dark:bg-[#131c31]/70 border-slate-200/80 dark:border-[#1e293b]'
            }">
              <div class="flex items-center justify-between pb-2 mb-2 border-b border-slate-200/70 dark:border-[#1e293b]">
                <div>
                  <div class="text-sm font-extrabold ${isToday ? 'text-blue-600 dark:text-blue-400' : 'text-slate-800 dark:text-white'}">${E.escapeHtml(dayName)} ${isToday ? '⭐' : ''}</div>
                  <div class="text-xs font-mono text-slate-400">${E.escapeHtml(iso.slice(5))}</div>
                </div>
                <span class="text-xs font-mono font-bold px-2 py-0.5 rounded-full bg-white dark:bg-[#0e1525] text-slate-500">${Math.round(totalMins / 60 * 10) / 10}${tr('س', 'h')}</span>
              </div>
              <div class="space-y-2 flex-1">
                ${dayTasks.length === 0
                  ? `<div class="text-xs sm:text-sm text-slate-400 text-center py-6">${E.escapeHtml(tr('يوم فارغ', 'Free day'))}</div>`
                  : dayTasks.map((t) => `
                    <div draggable="true" data-week-task-id="${t.id}" class="cursor-grab p-2.5 rounded-xl bg-white dark:bg-[#0e1525] border border-slate-200/80 dark:border-[#1e293b] hover:border-blue-500/50 space-y-1.5 text-xs sm:text-sm shadow-xs">
                      <div class="flex items-start gap-2">
                        <input type="checkbox" ${t.completed ? 'checked' : ''} data-week-toggle="${t.id}" class="mt-1 w-4 h-4 rounded accent-blue-600 cursor-pointer shrink-0" />
                        <span dir="auto" class="bidi-aware font-bold leading-snug ${t.completed ? 'line-through text-slate-400' : 'text-slate-800 dark:text-slate-100'}">${E.escapeHtml(root.getTaskTitle(t))}</span>
                      </div>
                      <div class="flex items-center justify-between text-xs text-slate-400 font-mono">
                        <span>${E.escapeHtml(t.startTime || '')}</span>
                        <button type="button" data-week-focus="${t.id}" class="text-blue-500 hover:underline font-sans font-bold">${E.escapeHtml(tr('تركيز', 'Focus'))}</button>
                      </div>
                    </div>
                  `).join('')}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    container.innerHTML = `<div class="bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b] rounded-3xl p-6 shadow-sm space-y-5">${headerHtml}${unscheduledHtml}${gridHtml}</div>`;

    if (container.dataset.delegatedBound !== '1') {
      container.dataset.delegatedBound = '1';
      container.addEventListener('click', (ev) => {
        const tgt = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!tgt) return;
        const curOff = Number(root.state.weeklyPlannerOffset || 0);
        if (tgt.id === 'btnWeekPrev') { root.state.weeklyPlannerOffset = curOff - 1; renderWeeklyPlanner(); return; }
        if (tgt.id === 'btnWeekToday') { root.state.weeklyPlannerOffset = 0; renderWeeklyPlanner(); return; }
        if (tgt.id === 'btnWeekNext') { root.state.weeklyPlannerOffset = curOff + 1; renderWeeklyPlanner(); return; }
        const schedId = tgt.getAttribute('data-schedule-today');
        if (schedId) {
          const t = root.state.tasks.find((x) => x.id === schedId);
          if (t) {
            t.dueDate = E.getLocalIsoDate();
            t.updatedAt = Date.now();
            root.renderApp();
            if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
            else root.saveState();
          }
          return;
        }
        const focusId = tgt.getAttribute('data-week-focus');
        if (focusId) root.focusOnTask(focusId);
      });
      container.addEventListener('change', (ev) => {
        const chk = ev.target && ev.target.closest ? ev.target.closest('[data-week-toggle]') : null;
        if (chk) root.toggleTaskComplete(chk.getAttribute('data-week-toggle'));
      });
      container.addEventListener('dragstart', (ev) => {
        const el = ev.target && ev.target.closest ? ev.target.closest('[data-week-task-id]') : null;
        if (!el) return;
        draggedTaskId = el.getAttribute('data-week-task-id');
        if (ev.dataTransfer) ev.dataTransfer.setData('text/plain', draggedTaskId);
      });
      container.addEventListener('dragover', (ev) => {
        const dayEl = ev.target && ev.target.closest ? ev.target.closest('[data-week-day]') : null;
        if (!dayEl) return;
        ev.preventDefault();
        dayEl.classList.add('ring-2', 'ring-blue-500');
      });
      container.addEventListener('dragleave', (ev) => {
        const dayEl = ev.target && ev.target.closest ? ev.target.closest('[data-week-day]') : null;
        if (dayEl && !dayEl.contains(ev.relatedTarget)) dayEl.classList.remove('ring-2', 'ring-blue-500');
      });
      container.addEventListener('drop', (ev) => {
        const dayEl = ev.target && ev.target.closest ? ev.target.closest('[data-week-day]') : null;
        if (!dayEl) return;
        ev.preventDefault();
        dayEl.classList.remove('ring-2', 'ring-blue-500');
        const id = draggedTaskId || (ev.dataTransfer && ev.dataTransfer.getData('text/plain'));
        const newIso = dayEl.getAttribute('data-week-day');
        const t = root.state.tasks.find((x) => x.id === id);
        if (t && newIso) {
          t.dueDate = newIso;
          t.updatedAt = Date.now();
          root.renderApp();
          root.showToast(tr(`📅 تم نقل المهمة إلى ${newIso}`, `📅 Rescheduled to ${newIso}`), 'info');
          if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
          else root.saveState();
        }
      });
    }
  }

  /* ========================================================================
   * 2. PROJECTS & MILESTONES MODULE
   * ======================================================================== */
  let selectedProjectStatusFilter = 'all';
  let modalDraftMilestones = [];

  function setProjectStatusFilter(st) {
    selectedProjectStatusFilter = st;
    ['all', 'active', 'on_hold', 'completed'].forEach((k) => {
      const btn = document.getElementById('filterProj_' + k);
      if (btn) {
        btn.className = k === st
          ? 'px-3.5 py-1.5 rounded-xl text-xs font-bold bg-blue-600 text-white shadow-sm'
          : 'px-3.5 py-1.5 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-400';
      }
    });
    renderProjectsModule();
  }

  function renderProjectsModule() {
    const container = document.getElementById('projectsGridContainer');
    const summaryEl = document.getElementById('projectsSummaryStrip');
    if (!container || !root.state) return;

    const projects = Array.isArray(root.state.projects) ? root.state.projects : [];
    const goals = Array.isArray(root.state.goals) ? root.state.goals : [];
    const tasks = Array.isArray(root.state.tasks) ? root.state.tasks : [];

    if (summaryEl) {
      const activeCount = projects.filter((p) => p.status === 'active').length;
      const doneCount = projects.filter((p) => p.status === 'completed').length;
      const totalProjTasks = tasks.filter((t) => t.projectId).length;
      const doneProjTasks = tasks.filter((t) => t.projectId && t.completed).length;
      summaryEl.innerHTML = `
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('المشاريع النشطة', 'Active Projects'))}</div>
          <div class="text-2xl font-extrabold text-blue-600 dark:text-blue-400 mt-1">${activeCount}</div>
        </div>
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('مشاريع مكتملة', 'Completed'))}</div>
          <div class="text-2xl font-extrabold text-emerald-500 mt-1">${doneCount}</div>
        </div>
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('مهام ضمن المشاريع', 'Project Tasks'))}</div>
          <div class="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">${doneProjTasks}/${totalProjTasks}</div>
        </div>
      `;
    }

    const filtered = projects.filter((p) => selectedProjectStatusFilter === 'all' || p.status === selectedProjectStatusFilter);

    if (filtered.length === 0) {
      container.innerHTML = `<div class="col-span-full text-center py-12 text-sm sm:text-base text-slate-400 border border-dashed border-slate-200 dark:border-[#1e293b] rounded-3xl">${E.escapeHtml(tr('لا توجد مشاريع في هذا التصنيف بعد. أنشئ مشروعك الأول الآن!', 'No projects in this filter yet. Create your first project!'))}</div>`;
      return;
    }

    const statusBadges = {
      active: { ar: 'نشط', en: 'Active', cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400' },
      on_hold: { ar: 'معلق', en: 'On Hold', cls: 'bg-amber-500/15 text-amber-500' },
      completed: { ar: 'مكتمل', en: 'Completed', cls: 'bg-emerald-500/15 text-emerald-500' },
      archived: { ar: 'مؤرشف', en: 'Archived', cls: 'bg-slate-500/15 text-slate-400' }
    };

    container.innerHTML = filtered.map((p) => {
      const stats = E.computeProjectStats(p, tasks);
      const linkedGoal = goals.find((g) => g.id === p.goalId);
      const sb = statusBadges[p.status] || statusBadges.active;
      const msHtml = (p.milestones || []).map((m) => `
        <label class="flex items-center gap-2.5 text-sm text-slate-600 dark:text-slate-300 cursor-pointer leading-relaxed">
          <input type="checkbox" ${m.done ? 'checked' : ''} data-proj-ms-toggle="${p.id}" data-ms-id="${m.id}" class="w-4 h-4 rounded accent-blue-600 shrink-0" />
          <span class="bidi-aware ${m.done ? 'line-through text-slate-400' : ''}">${E.escapeHtml(getLocalizedField(m, 'title'))}</span>
        </label>
      `).join('');

      return `
        <div class="app-card p-6 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b] shadow-sm flex flex-col justify-between space-y-5" style="border-top: 4px solid ${E.escapeHtml(p.color || '#2563eb')}">
          <div class="space-y-4">
            <div class="flex items-start justify-between gap-3">
              <div class="flex items-center gap-3 min-w-0">
                <div class="w-11 h-11 rounded-2xl flex items-center justify-center text-xl shrink-0" style="background:${E.escapeHtml(p.color || '#2563eb')}20">${E.escapeHtml(p.icon || '📁')}</div>
                <div class="min-w-0">
                  <h3 dir="auto" class="bidi-aware font-extrabold text-base sm:text-lg leading-snug text-slate-900 dark:text-white truncate">${E.escapeHtml(getProjectName(p))}</h3>
                  <div class="flex flex-wrap items-center gap-2 mt-1">
                    <span class="text-xs font-bold px-2.5 py-0.5 rounded-full ${sb.cls}">${E.escapeHtml(tr(sb.ar, sb.en))}</span>
                    ${p.targetDate ? `<span class="text-xs font-mono text-slate-400">📅 ${E.escapeHtml(p.targetDate)}</span>` : ''}
                  </div>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" data-proj-edit="${p.id}" class="p-2 rounded-xl bg-slate-100 dark:bg-[#131c31] text-sm hover:text-blue-500">✎</button>
                <button type="button" data-proj-del="${p.id}" class="p-2 rounded-xl bg-slate-100 dark:bg-[#131c31] text-sm hover:text-rose-500">🗑</button>
              </div>
            </div>

            ${getLocalizedField(p, 'description') ? `<p dir="auto" class="bidi-aware text-sm leading-relaxed text-slate-500 dark:text-slate-400">${E.escapeHtml(getLocalizedField(p, 'description'))}</p>` : ''}

            ${linkedGoal ? `
              <div class="px-3 py-2 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs sm:text-sm font-bold text-indigo-600 dark:text-indigo-300 flex items-center gap-2">
                <span>🎯</span>
                <span class="truncate">${E.escapeHtml(tr('مرتبط بالهدف:', 'Goal:'))} ${E.escapeHtml(getGoalTitle(linkedGoal))}</span>
              </div>
            ` : ''}

            <div class="space-y-1.5">
              <div class="flex items-center justify-between text-sm font-bold">
                <span class="text-slate-500">${E.escapeHtml(tr('نسبة الإنجاز', 'Progress'))}</span>
                <span class="text-blue-600 dark:text-blue-400 font-extrabold">${stats.progressPct}% (${stats.doneTasks}/${stats.totalTasks} ${E.escapeHtml(tr('مهام', 'tasks'))})</span>
              </div>
              <div class="w-full h-2.5 rounded-full bg-slate-100 dark:bg-[#131c31] overflow-hidden">
                <div class="h-full rounded-full transition-all duration-300" style="width:${stats.progressPct}%; background:${E.escapeHtml(p.color || '#2563eb')}"></div>
              </div>
            </div>

            ${msHtml ? `
              <div class="pt-3 border-t border-slate-100 dark:border-[#1e293b] space-y-2">
                <div class="text-xs sm:text-sm font-extrabold text-slate-500 dark:text-slate-400">${E.escapeHtml(tr('المعالم الرئيسية (Milestones):', 'Milestones:'))}</div>
                ${msHtml}
              </div>
            ` : ''}
          </div>

          <div class="pt-4 border-t border-slate-100 dark:border-[#1e293b] flex items-center justify-between gap-2 flex-wrap">
            <span class="text-xs sm:text-sm font-mono font-bold text-emerald-600 dark:text-emerald-400">⏱️ ${E.formatHMS(stats.trackedSeconds)}</span>
            <div class="flex items-center gap-2">
              <button type="button" data-proj-add-task="${p.id}" class="px-3.5 py-2 rounded-xl bg-blue-600/15 text-blue-600 dark:text-blue-400 hover:bg-blue-600 hover:text-white text-xs sm:text-sm font-extrabold transition">+ ${E.escapeHtml(tr('مهمة', 'Task'))}</button>
              <button type="button" data-proj-open-tasks="${p.id}" class="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs sm:text-sm font-extrabold transition">${E.escapeHtml(tr('فتح المهام ←', 'Open Tasks →'))}</button>
            </div>
          </div>
        </div>
      `;
    }).join('');

    if (container.dataset.delegatedBound !== '1') {
      container.dataset.delegatedBound = '1';
      container.addEventListener('click', (ev) => {
        const b = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!b) return;
        if (b.hasAttribute('data-proj-edit')) openProjectModal(b.getAttribute('data-proj-edit'));
        else if (b.hasAttribute('data-proj-del')) deleteProject(b.getAttribute('data-proj-del'));
        else if (b.hasAttribute('data-proj-add-task')) root.openTaskModal(null, { projectId: b.getAttribute('data-proj-add-task') });
        else if (b.hasAttribute('data-proj-open-tasks')) {
          root.state.selectedProjectFilter = b.getAttribute('data-proj-open-tasks');
          root.switchMainView('split');
        }
      });
      container.addEventListener('change', (ev) => {
        const chk = ev.target && ev.target.closest ? ev.target.closest('[data-proj-ms-toggle]') : null;
        if (!chk) return;
        const pid = chk.getAttribute('data-proj-ms-toggle');
        const mid = chk.getAttribute('data-ms-id');
        const proj = root.state.projects.find((x) => x.id === pid);
        const ms = proj && proj.milestones ? proj.milestones.find((m) => m.id === mid) : null;
        if (ms) {
          ms.done = Boolean(chk.checked);
          proj.updatedAt = Date.now();
          if (ms.done && typeof root.playChime === 'function') root.playChime('tick');
          root.renderApp();
          if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
          else root.saveState();
        }
      });
    }
  }

  function openProjectModal(projId) {
    const overlay = document.getElementById('projectModalOverlay');
    if (!overlay || !root.state) return;
    const existing = projId ? (root.state.projects || []).find((p) => p.id === projId) : null;

    document.getElementById('modalEditingProjectId').value = existing ? existing.id : '';
    document.getElementById('modalProjectTitle').value = existing ? getProjectName(existing) : '';
    document.getElementById('modalProjectDesc').value = existing ? getLocalizedField(existing, 'description') : '';
    document.getElementById('modalProjectIcon').value = existing ? (existing.icon || '📁') : '🚀';
    document.getElementById('modalProjectColor').value = existing ? (existing.color || '#2563eb') : '#2563eb';
    document.getElementById('modalProjectStatus').value = existing ? (existing.status || 'active') : 'active';
    document.getElementById('modalProjectTargetDate').value = existing ? (existing.targetDate || '') : '';

    const goalSel = document.getElementById('modalProjectGoalId');
    if (goalSel) {
      goalSel.innerHTML = `<option value="">${E.escapeHtml(tr('بدون ربط بهدف', 'No linked goal'))}</option>` +
        (root.state.goals || []).map((g) => `<option value="${g.id}">${E.escapeHtml(g.icon || '🎯')} ${E.escapeHtml(getGoalTitle(g))}</option>`).join('');
      goalSel.value = existing && existing.goalId ? existing.goalId : '';
    }

    modalDraftMilestones = existing && Array.isArray(existing.milestones)
      ? JSON.parse(JSON.stringify(existing.milestones))
      : [];
    renderModalDraftMilestones();

    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
  }

  function closeProjectModal() {
    const overlay = document.getElementById('projectModalOverlay');
    if (overlay) {
      overlay.classList.add('hidden');
      overlay.classList.remove('flex');
    }
  }

  function addDraftMilestoneInModal() {
    const inp = document.getElementById('inputModalNewMilestone');
    const txt = (inp && inp.value ? inp.value : '').trim();
    if (!txt) return;
    modalDraftMilestones.push({ id: E.uid('ms'), title: txt, titleAr: txt, titleEn: txt, done: false, dueDate: '' });
    inp.value = '';
    renderModalDraftMilestones();
  }

  function renderModalDraftMilestones() {
    const list = document.getElementById('modalDraftMilestonesList');
    if (!list) return;
    list.innerHTML = modalDraftMilestones.map((m) => `
      <div class="flex items-center justify-between px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#131c31] text-sm">
        <span class="bidi-aware">${E.escapeHtml(getLocalizedField(m, 'title'))}</span>
        <button type="button" data-rm-ms="${m.id}" class="text-rose-500 font-bold">✕</button>
      </div>
    `).join('');
    list.querySelectorAll('[data-rm-ms]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.getAttribute('data-rm-ms');
        modalDraftMilestones = modalDraftMilestones.filter((x) => x.id !== id);
        renderModalDraftMilestones();
      });
    });
  }

  function handleProjectModalSave(e) {
    e.preventDefault();
    const editingId = document.getElementById('modalEditingProjectId').value;
    const name = document.getElementById('modalProjectTitle').value.trim();
    if (!name) return;
    const desc = document.getElementById('modalProjectDesc').value.trim();
    const isEn = root.state && root.state.lang === 'en';
    const existing = editingId ? (root.state.projects || []).find((p) => p.id === editingId) : null;
    const now = Date.now();
    const payload = {
      name,
      nameAr: existing ? (!isEn ? name : (existing.nameAr || name)) : name,
      nameEn: existing ? (isEn ? name : (existing.nameEn || name)) : name,
      description: desc,
      descriptionAr: existing ? (!isEn ? desc : (existing.descriptionAr || '')) : desc,
      descriptionEn: existing ? (isEn ? desc : (existing.descriptionEn || '')) : desc,
      icon: document.getElementById('modalProjectIcon').value.trim() || '📁',
      color: document.getElementById('modalProjectColor').value || '#2563eb',
      status: document.getElementById('modalProjectStatus').value || 'active',
      targetDate: document.getElementById('modalProjectTargetDate').value || '',
      goalId: document.getElementById('modalProjectGoalId').value || null,
      milestones: [...modalDraftMilestones],
      updatedAt: now
    };

    if (!Array.isArray(root.state.projects)) root.state.projects = [];
    if (editingId) {
      const idx = root.state.projects.findIndex((p) => p.id === editingId);
      if (idx !== -1) {
        root.state.projects[idx] = E.normalizeProject(Object.assign({}, root.state.projects[idx], payload));
      }
    } else {
      root.state.projects.unshift(E.normalizeProject(Object.assign({ id: E.uid('proj'), createdAt: now }, payload)));
    }
    closeProjectModal();
    root.saveState();
    root.renderApp();
    root.showToast(tr('✓ تم حفظ المشروع بنجاح', '✓ Project saved'), 'success');
  }

  function deleteProject(projId) {
    const idx = (root.state.projects || []).findIndex((p) => p.id === projId);
    if (idx === -1) return;
    const removed = root.state.projects.splice(idx, 1)[0];
    const affectedTasks = root.state.tasks.filter((t) => t.projectId === projId).map((t) => t.id);
    root.state.tasks.forEach((t) => {
      if (t.projectId === projId) { t.projectId = null; t.updatedAt = Date.now(); }
    });
    recordDeletionTombstone(projId, 'project');
    if (root.state.selectedProjectFilter === projId) root.state.selectedProjectFilter = 'all';
    root.saveState();
    root.renderApp();
    pushUndo('تم حذف المشروع', 'Project deleted', () => {
      root.state.projects.splice(idx, 0, removed);
      root.state.deletedItems = (root.state.deletedItems || []).filter((d) => d.id !== projId);
      root.state.tasks.forEach((t) => { if (affectedTasks.includes(t.id)) t.projectId = projId; });
      root.saveState();
      root.renderApp();
    });
  }

  /* ========================================================================
   * 3. GOALS & OKRs MODULE
   * ======================================================================== */
  let selectedGoalAreaFilter = 'all';
  let modalDraftKRs = [];

  function setGoalAreaFilter(area) {
    selectedGoalAreaFilter = area;
    ['all', 'Work', 'Learning', 'Health', 'Finance', 'Personal'].forEach((k) => {
      const btn = document.getElementById('filterGoalArea_' + k);
      if (btn) {
        btn.className = k === area
          ? 'px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-600 text-white shadow-sm'
          : 'px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-400';
      }
    });
    renderGoalsModule();
  }

  function renderGoalsModule() {
    const container = document.getElementById('goalsGridContainer');
    const summaryEl = document.getElementById('goalsSummaryStrip');
    if (!container || !root.state) return;

    const goals = Array.isArray(root.state.goals) ? root.state.goals : [];
    const projects = Array.isArray(root.state.projects) ? root.state.projects : [];

    if (summaryEl) {
      const avgPct = goals.length > 0
        ? Math.round(goals.reduce((acc, g) => acc + E.computeGoalProgress(g, root.state), 0) / goals.length)
        : 0;
      const onTrack = goals.filter((g) => g.status === 'on_track' || g.status === 'achieved').length;
      const atRisk = goals.filter((g) => g.status === 'at_risk' || g.status === 'behind').length;
      summaryEl.innerHTML = `
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('إجمالي الأهداف', 'Total Goals'))}</div>
          <div class="text-2xl font-extrabold text-slate-900 dark:text-white mt-1">${goals.length}</div>
        </div>
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('متوسط التقدم العام', 'Avg OKR Progress'))}</div>
          <div class="text-2xl font-extrabold text-blue-600 dark:text-blue-400 mt-1">${avgPct}%</div>
        </div>
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('على المسار الصحيح', 'On Track / Achieved'))}</div>
          <div class="text-2xl font-extrabold text-emerald-500 mt-1">${onTrack}</div>
        </div>
        <div class="p-4 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b]">
          <div class="text-sm text-slate-500 font-bold">${E.escapeHtml(tr('تحتاج متابعة', 'Needs Attention'))}</div>
          <div class="text-2xl font-extrabold text-amber-500 mt-1">${atRisk}</div>
        </div>
      `;
    }

    const filtered = goals.filter((g) => selectedGoalAreaFilter === 'all' || g.area === selectedGoalAreaFilter);
    if (filtered.length === 0) {
      container.innerHTML = `<div class="col-span-full text-center py-12 text-sm sm:text-base text-slate-400 border border-dashed border-slate-200 dark:border-[#1e293b] rounded-3xl">${E.escapeHtml(tr('لا توجد أهداف في هذا المجال بعد. أضف هدفاً ونتائجه الرئيسية الآن!', 'No goals in this area yet. Create a Goal with measurable Key Results!'))}</div>`;
      return;
    }

    const statusMap = {
      on_track: { ar: 'على المسار', en: 'On Track', cls: 'bg-emerald-500/15 text-emerald-500' },
      at_risk: { ar: 'معرض للخطر', en: 'At Risk', cls: 'bg-amber-500/15 text-amber-500' },
      behind: { ar: 'متأخر', en: 'Behind', cls: 'bg-rose-500/15 text-rose-500' },
      achieved: { ar: 'تحقق ✓', en: 'Achieved ✓', cls: 'bg-blue-500/15 text-blue-500' }
    };

    const circumference = 2 * Math.PI * 24;

    container.innerHTML = filtered.map((g) => {
      const pct = E.computeGoalProgress(g, root.state);
      const dashOffset = circumference - (pct / 100) * circumference;
      const sm = statusMap[g.status] || statusMap.on_track;
      const alignedProjects = projects.filter((p) => p.goalId === g.id);

      const krsHtml = (g.keyResults || []).map((kr) => {
        const res = E.computeKeyResultProgress(kr, root.state);
        const isAuto = kr.metricType && kr.metricType.startsWith('auto_');
        return `
          <div class="p-3.5 rounded-2xl bg-slate-50 dark:bg-[#131c31] border border-slate-200/80 dark:border-[#1e293b] space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <span dir="auto" class="bidi-aware text-sm font-bold leading-snug text-slate-800 dark:text-slate-100">${E.escapeHtml(getLocalizedField(kr, 'title'))}</span>
              <span class="text-xs sm:text-sm font-mono font-extrabold text-blue-600 dark:text-blue-400 shrink-0">${res.currentDisplay}/${res.targetDisplay} ${E.escapeHtml(res.unit)} (${res.pct}%)</span>
            </div>
            <div class="w-full h-2 rounded-full bg-white dark:bg-[#070b14] overflow-hidden">
              <div class="h-full rounded-full bg-blue-600 transition-all duration-300" style="width:${res.pct}%"></div>
            </div>
            <div class="flex items-center justify-between text-xs">
              ${isAuto
                ? `<span class="text-emerald-600 dark:text-emerald-400 font-bold">⚡ ${E.escapeHtml(tr('تحديث تلقائي من المشاريع والمهام', 'Auto-calculated from Projects/Tasks'))}</span>`
                : `<div class="flex items-center gap-1.5">
                    <button type="button" data-kr-step="${g.id}" data-kr-id="${kr.id}" data-delta="1" class="px-2.5 py-1 rounded-lg bg-blue-600/15 text-blue-600 dark:text-blue-400 hover:bg-blue-600 hover:text-white font-extrabold transition">+1</button>
                    <button type="button" data-kr-step="${g.id}" data-kr-id="${kr.id}" data-delta="5" class="px-2.5 py-1 rounded-lg bg-blue-600/15 text-blue-600 dark:text-blue-400 hover:bg-blue-600 hover:text-white font-extrabold transition">+5</button>
                    <button type="button" data-kr-step="${g.id}" data-kr-id="${kr.id}" data-delta="-1" class="px-2.5 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-bold transition">-1</button>
                  </div>`
              }
            </div>
          </div>
        `;
      }).join('');

      return `
        <div class="app-card p-6 sm:p-7 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b] shadow-sm space-y-5">
          <div class="flex items-start justify-between gap-4">
            <div class="flex items-center gap-4 min-w-0">
              <div class="relative w-16 h-16 shrink-0 flex items-center justify-center">
                <svg class="w-16 h-16 -rotate-90" viewBox="0 0 60 60">
                  <circle cx="30" cy="30" r="24" fill="none" stroke="currentColor" stroke-width="5" class="text-slate-200 dark:text-slate-800"></circle>
                  <circle cx="30" cy="30" r="24" fill="none" stroke="${E.escapeHtml(g.color || '#2563eb')}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${circumference}" stroke-dashoffset="${dashOffset}"></circle>
                </svg>
                <span class="absolute text-xs font-extrabold text-slate-900 dark:text-white">${pct}%</span>
              </div>
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-xs px-2.5 py-0.5 rounded-full font-bold ${sm.cls}">${E.escapeHtml(tr(sm.ar, sm.en))}</span>
                  <span class="text-xs px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-[#131c31] text-slate-500 font-bold">${E.escapeHtml(g.horizon || '2026')}</span>
                  <span class="text-xs px-2.5 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 font-bold">${E.escapeHtml(g.area || 'Work')}</span>
                </div>
                <h3 dir="auto" class="bidi-aware font-extrabold text-base sm:text-lg leading-snug text-slate-900 dark:text-white">${E.escapeHtml(g.icon || '🎯')} ${E.escapeHtml(getGoalTitle(g))}</h3>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" data-goal-edit="${g.id}" class="p-2 rounded-xl bg-slate-100 dark:bg-[#131c31] text-sm hover:text-blue-500">✎</button>
              <button type="button" data-goal-del="${g.id}" class="p-2 rounded-xl bg-slate-100 dark:bg-[#131c31] text-sm hover:text-rose-500">🗑</button>
            </div>
          </div>

          ${getLocalizedField(g, 'description') ? `<p dir="auto" class="bidi-aware text-sm leading-relaxed text-slate-500 dark:text-slate-400">${E.escapeHtml(getLocalizedField(g, 'description'))}</p>` : ''}

          <div class="space-y-2.5">
            <div class="text-xs sm:text-sm font-extrabold text-slate-500">${E.escapeHtml(tr('النتائج الرئيسية القابلة للقياس (Key Results):', 'Measurable Key Results (KRs):'))}</div>
            ${krsHtml || `<div class="text-sm text-slate-400">${E.escapeHtml(tr('لم تُضف نتائج رئيسية بعد.', 'No Key Results defined yet.'))}</div>`}
          </div>

          ${alignedProjects.length > 0 ? `
            <div class="pt-3 border-t border-slate-100 dark:border-[#1e293b] flex flex-wrap items-center gap-2 text-xs sm:text-sm">
              <span class="font-bold text-slate-400">${E.escapeHtml(tr('المشاريع المرتبطة:', 'Aligned Projects:'))}</span>
              ${alignedProjects.map((p) => `<span class="px-2.5 py-1 rounded-xl bg-slate-100 dark:bg-[#131c31] font-bold">${E.escapeHtml(p.icon || '📁')} ${E.escapeHtml(getProjectName(p))}</span>`).join('')}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');

    if (container.dataset.delegatedBound !== '1') {
      container.dataset.delegatedBound = '1';
      container.addEventListener('click', (ev) => {
        const b = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!b) return;
        if (b.hasAttribute('data-goal-edit')) { openGoalModal(b.getAttribute('data-goal-edit')); return; }
        if (b.hasAttribute('data-goal-del')) { deleteGoal(b.getAttribute('data-goal-del')); return; }
        if (b.hasAttribute('data-kr-step')) {
          const gid = b.getAttribute('data-kr-step');
          const krid = b.getAttribute('data-kr-id');
          const delta = Number(b.getAttribute('data-delta') || 1);
          const goal = root.state.goals.find((x) => x.id === gid);
          const kr = goal && goal.keyResults ? goal.keyResults.find((k) => k.id === krid) : null;
          if (kr) {
            kr.currentValue = Math.max(0, Number(kr.currentValue || 0) + delta);
            kr.updatedAt = Date.now();
            goal.updatedAt = Date.now();
            const newPct = E.computeGoalProgress(goal, root.state);
            if (newPct >= 100) {
              goal.status = 'achieved';
              if (typeof root.playChime === 'function') root.playChime('complete');
            }
            root.renderApp();
            if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
            else root.saveState();
          }
        }
      });
    }
  }

  function openGoalModal(goalId) {
    const overlay = document.getElementById('goalModalOverlay');
    if (!overlay || !root.state) return;
    const existing = goalId ? (root.state.goals || []).find((g) => g.id === goalId) : null;

    document.getElementById('modalEditingGoalId').value = existing ? existing.id : '';
    document.getElementById('modalGoalTitle').value = existing ? getGoalTitle(existing) : '';
    document.getElementById('modalGoalDesc').value = existing ? getLocalizedField(existing, 'description') : '';
    document.getElementById('modalGoalArea').value = existing ? (existing.area || 'Work') : 'Work';
    document.getElementById('modalGoalHorizon').value = existing ? (existing.horizon || 'Q4 2026') : 'Q4 2026';
    document.getElementById('modalGoalStatus').value = existing ? (existing.status || 'on_track') : 'on_track';
    document.getElementById('modalGoalColor').value = existing ? (existing.color || '#2563eb') : '#2563eb';
    document.getElementById('modalGoalIcon').value = existing ? (existing.icon || '🎯') : '🎯';

    const krProjSel = document.getElementById('selectKrLinkedProject');
    if (krProjSel) {
      krProjSel.innerHTML = `<option value="">${E.escapeHtml(tr('رقم يدوي (هدف كمي)', 'Manual Metric'))}</option>` +
        (root.state.projects || []).map((p) => `<option value="${p.id}">⚡ ${E.escapeHtml(tr('تقدم مشروع:', 'Auto Project:'))} ${E.escapeHtml(getProjectName(p))}</option>`).join('');
    }

    modalDraftKRs = existing && Array.isArray(existing.keyResults)
      ? JSON.parse(JSON.stringify(existing.keyResults))
      : [];
    renderModalDraftKRs();

    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
  }

  function closeGoalModal() {
    const overlay = document.getElementById('goalModalOverlay');
    if (overlay) {
      overlay.classList.add('hidden');
      overlay.classList.remove('flex');
    }
  }

  function addDraftKrInModal() {
    const titleInp = document.getElementById('inputModalNewKrTitle');
    const targetInp = document.getElementById('inputModalNewKrTarget');
    const unitInp = document.getElementById('inputModalNewKrUnit');
    const projSel = document.getElementById('selectKrLinkedProject');
    const title = (titleInp && titleInp.value ? titleInp.value : '').trim();
    if (!title) return;

    const linkedProjectId = projSel ? projSel.value : '';
    modalDraftKRs.push({
      id: E.uid('kr'),
      title,
      titleAr: title,
      titleEn: title,
      metricType: linkedProjectId ? 'auto_project' : 'number',
      startValue: 0,
      currentValue: 0,
      targetValue: linkedProjectId ? 100 : (Number(targetInp && targetInp.value) || 100),
      unit: linkedProjectId ? '%' : ((unitInp && unitInp.value.trim()) || '%'),
      linkedProjectId: linkedProjectId || null,
      updatedAt: Date.now()
    });
    titleInp.value = '';
    renderModalDraftKRs();
  }

  function renderModalDraftKRs() {
    const list = document.getElementById('modalDraftKRsList');
    if (!list) return;
    list.innerHTML = modalDraftKRs.map((kr) => `
      <div class="flex items-center justify-between px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#131c31] text-sm gap-2">
        <span class="bidi-aware truncate">${E.escapeHtml(getLocalizedField(kr, 'title'))} (${kr.metricType === 'auto_project' ? E.escapeHtml(tr('⚡ تلقائي', '⚡ Auto')) : `${kr.targetValue} ${kr.unit}`})</span>
        <button type="button" data-rm-kr="${kr.id}" class="text-rose-500 font-bold shrink-0">✕</button>
      </div>
    `).join('');
    list.querySelectorAll('[data-rm-kr]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.getAttribute('data-rm-kr');
        modalDraftKRs = modalDraftKRs.filter((x) => x.id !== id);
        renderModalDraftKRs();
      });
    });
  }

  function handleGoalModalSave(e) {
    e.preventDefault();
    const editingId = document.getElementById('modalEditingGoalId').value;
    const title = document.getElementById('modalGoalTitle').value.trim();
    if (!title) return;
    const desc = document.getElementById('modalGoalDesc').value.trim();
    const isEn = root.state && root.state.lang === 'en';
    const existing = editingId ? (root.state.goals || []).find((g) => g.id === editingId) : null;
    const now = Date.now();
    const payload = {
      title,
      titleAr: existing ? (!isEn ? title : (existing.titleAr || title)) : title,
      titleEn: existing ? (isEn ? title : (existing.titleEn || title)) : title,
      description: desc,
      descriptionAr: existing ? (!isEn ? desc : (existing.descriptionAr || '')) : desc,
      descriptionEn: existing ? (isEn ? desc : (existing.descriptionEn || '')) : desc,
      area: document.getElementById('modalGoalArea').value || 'Work',
      horizon: document.getElementById('modalGoalHorizon').value.trim() || 'Q4 2026',
      status: document.getElementById('modalGoalStatus').value || 'on_track',
      color: document.getElementById('modalGoalColor').value || '#2563eb',
      icon: document.getElementById('modalGoalIcon').value.trim() || '🎯',
      keyResults: [...modalDraftKRs],
      updatedAt: now
    };
    if (!Array.isArray(root.state.goals)) root.state.goals = [];
    if (editingId) {
      const idx = root.state.goals.findIndex((g) => g.id === editingId);
      if (idx !== -1) {
        root.state.goals[idx] = E.normalizeGoal(Object.assign({}, root.state.goals[idx], payload));
      }
    } else {
      root.state.goals.unshift(E.normalizeGoal(Object.assign({ id: E.uid('goal'), createdAt: now }, payload)));
    }
    closeGoalModal();
    root.saveState();
    root.renderApp();
    root.showToast(tr('🎯 تم حفظ الهدف بنجاح', '🎯 Goal saved'), 'success');
  }

  function deleteGoal(goalId) {
    const idx = (root.state.goals || []).findIndex((g) => g.id === goalId);
    if (idx === -1) return;
    const removed = root.state.goals.splice(idx, 1)[0];
    const now = Date.now();
    const affectedProjects = (root.state.projects || []).filter((p) => p.goalId === goalId).map((p) => p.id);
    const affectedTasks = (root.state.tasks || []).filter((t) => t.goalId === goalId).map((t) => t.id);
    (root.state.projects || []).forEach((p) => { if (p.goalId === goalId) { p.goalId = null; p.updatedAt = now; } });
    (root.state.tasks || []).forEach((t) => { if (t.goalId === goalId) { t.goalId = null; t.updatedAt = now; } });
    recordDeletionTombstone(goalId, 'goal');
    root.renderApp();
    if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
    else root.saveState();
    pushUndo('تم حذف الهدف', 'Goal deleted', () => {
      root.state.goals.splice(idx, 0, removed);
      root.state.deletedItems = (root.state.deletedItems || []).filter((d) => d.id !== goalId);
      const restoreTs = Date.now();
      (root.state.projects || []).forEach((p) => { if (affectedProjects.includes(p.id)) { p.goalId = goalId; p.updatedAt = restoreTs; } });
      (root.state.tasks || []).forEach((t) => { if (affectedTasks.includes(t.id)) { t.goalId = goalId; t.updatedAt = restoreTs; } });
      root.renderApp();
      if (root.MunjizSync && root.MunjizSync.scheduleSaveAfterPaint) root.MunjizSync.scheduleSaveAfterPaint(true);
      else root.saveState();
    });
  }

  /* ========================================================================
   * 4. ANALYTICS & PRODUCTIVITY INSIGHTS (PURE SVG CHARTS + HEATMAP)
   * ======================================================================== */
  function renderAnalyticsModule() {
    const container = document.getElementById('analyticsContentContainer');
    if (!container || !root.state) return;

    const tasks = root.state.tasks || [];
    const habits = root.state.habits || [];
    const sessions = root.state.focusSessions || [];
    const todayIso = E.getLocalIsoDate();

    const totalTasks = tasks.length;
    const doneTasks = tasks.filter((t) => t.completed).length;
    const completionPct = totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0;
    const totalFocusSec = tasks.reduce((s, t) => s + (Number(t.trackedSeconds) || 0), 0);

    // 7-day habit consistency
    let habitSlots = 0;
    let habitChecked = 0;
    for (let i = 0; i < 7; i++) {
      const iso = E.addDaysIso(todayIso, -i);
      habits.forEach((h) => {
        habitSlots++;
        if (h.historyByDate && h.historyByDate[iso]) habitChecked++;
      });
    }
    const habitConsistencyPct = habitSlots > 0 ? Math.round((habitChecked / habitSlots) * 100) : 0;

    // Productivity Score (weighted composite)
    const focusScorePart = Math.min(100, Math.round((totalFocusSec / (5 * 3600)) * 100));
    const prodScore = Math.round(completionPct * 0.45 + habitConsistencyPct * 0.35 + focusScorePart * 0.20);

    // Last 7 days focus minutes & task completions
    const last7Days = [];
    for (let i = 6; i >= 0; i--) {
      const iso = E.addDaysIso(todayIso, -i);
      const daySessMins = Math.round(
        sessions
          .filter((s) => E.getLocalIsoDate(new Date(Number(s.endedAt || 0))) === iso)
          .reduce((sum, s) => sum + (Number(s.durationSec) || 0), 0) / 60
      );
      const dayDone = tasks.filter((t) => t.completed && t.completedAt && E.getLocalIsoDate(new Date(Number(t.completedAt))) === iso).length;
      last7Days.push({ iso, label: iso.slice(5), focusMins: daySessMins, doneCount: dayDone });
    }
    const maxMins = Math.max(30, ...last7Days.map((d) => d.focusMins));

    const barWidth = 44;
    const gap = 20;
    const svgW = last7Days.length * (barWidth + gap);
    const svgH = 148;
    const barsSvg = last7Days.map((d, idx) => {
      const h = Math.max(4, Math.round((d.focusMins / maxMins) * 92));
      const x = idx * (barWidth + gap) + 10;
      const y = 110 - h;
      return `
        <g>
          <rect x="${x}" y="${y}" width="${barWidth}" height="${h}" rx="8" fill="#2563eb" opacity="0.88"></rect>
          <text x="${x + barWidth / 2}" y="${y - 6}" text-anchor="middle" fill="#60a5fa" font-size="12" font-weight="bold">${d.focusMins}${tr('د', 'm')}</text>
          <text x="${x + barWidth / 2}" y="134" text-anchor="middle" fill="#94a3b8" font-size="12">${E.escapeHtml(d.label)}</text>
        </g>
      `;
    }).join('');

    // 28-Day Habit Heatmap
    const heatmapDays = [];
    for (let i = 27; i >= 0; i--) {
      const iso = E.addDaysIso(todayIso, -i);
      const done = habits.filter((h) => h.historyByDate && h.historyByDate[iso]).length;
      const ratio = habits.length > 0 ? done / habits.length : 0;
      let cellCls = 'bg-slate-100 dark:bg-[#131c31]';
      if (ratio > 0 && ratio < 0.4) cellCls = 'bg-blue-500/30';
      else if (ratio >= 0.4 && ratio < 0.75) cellCls = 'bg-blue-500/65';
      else if (ratio >= 0.75) cellCls = 'bg-emerald-500';
      heatmapDays.push({ iso, done, total: habits.length, cellCls });
    }

    // Eisenhower balance
    const qCounts = { q1: 0, q2: 0, q3: 0, q4: 0 };
    tasks.forEach((t) => { qCounts[t.quadrant || 'q1'] = (qCounts[t.quadrant || 'q1'] || 0) + 1; });

    container.innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        <div class="p-5 rounded-3xl bg-gradient-to-br from-blue-600/20 to-indigo-600/10 border border-blue-500/30">
          <div class="text-sm font-bold text-blue-600 dark:text-blue-300">${E.escapeHtml(tr('مؤشر الإنتاجية العام', 'Productivity Score'))}</div>
          <div class="text-3xl font-extrabold text-slate-900 dark:text-white mt-1.5">${prodScore} <span class="text-sm text-slate-400">/ 100</span></div>
        </div>
        <div class="p-5 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b]">
          <div class="text-sm font-bold text-slate-500">${E.escapeHtml(tr('معدل إتمام المهام', 'Task Completion Rate'))}</div>
          <div class="text-3xl font-extrabold text-emerald-500 mt-1.5">${completionPct}%</div>
        </div>
        <div class="p-5 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b]">
          <div class="text-sm font-bold text-slate-500">${E.escapeHtml(tr('الالتزام بالعادات (7 أيام)', '7-Day Habit Consistency'))}</div>
          <div class="text-3xl font-extrabold text-blue-600 dark:text-blue-400 mt-1.5">${habitConsistencyPct}%</div>
        </div>
        <div class="p-5 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b]">
          <div class="text-sm font-bold text-slate-500">${E.escapeHtml(tr('إجمالي ساعات التركيز', 'Total Focus Logged'))}</div>
          <div class="text-3xl font-extrabold font-mono text-slate-900 dark:text-white mt-1.5">${E.formatHMS(totalFocusSec)}</div>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div class="lg:col-span-7 p-6 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b] space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="font-extrabold text-base sm:text-lg text-slate-900 dark:text-white">📊 ${E.escapeHtml(tr('دقائق التركيز المسجلة (آخر 7 أيام)', 'Focus Minutes Logged (Last 7 Days)'))}</h3>
            <span class="text-sm text-slate-400">${sessions.length} ${E.escapeHtml(tr('جلسة', 'sessions'))}</span>
          </div>
          <div class="overflow-x-auto">
            <svg viewBox="0 0 ${svgW} ${svgH}" class="w-full max-h-44">${barsSvg}</svg>
          </div>
        </div>

        <div class="lg:col-span-5 p-6 rounded-3xl bg-white dark:bg-[#0e1525] border border-slate-200/90 dark:border-[#1e293b] space-y-4">
          <h3 class="font-extrabold text-base sm:text-lg text-slate-900 dark:text-white">🟩 ${E.escapeHtml(tr('خريطة التزام العادات (28 يوماً)', '28-Day Habit Consistency Heatmap'))}</h3>
          <div class="grid grid-cols-7 gap-2">
            ${heatmapDays.map((d) => `
              <div title="${E.escapeHtml(d.iso)}: ${d.done}/${d.total}" class="h-9 rounded-lg ${d.cellCls} border border-slate-200/50 dark:border-[#1e293b] flex items-center justify-center text-xs font-mono font-bold text-slate-600 dark:text-slate-300">
                ${E.escapeHtml(d.iso.slice(8))}
              </div>
            `).join('')}
          </div>
          <div class="pt-2 border-t border-slate-100 dark:border-[#1e293b] grid grid-cols-4 gap-2 text-center text-xs sm:text-sm font-bold">
            <div class="p-2 rounded-xl bg-rose-500/10 text-rose-500">${tr('م1', 'Q1')}: ${qCounts.q1}</div>
            <div class="p-2 rounded-xl bg-blue-500/10 text-blue-500">${tr('م2', 'Q2')}: ${qCounts.q2}</div>
            <div class="p-2 rounded-xl bg-amber-500/10 text-amber-500">${tr('م3', 'Q3')}: ${qCounts.q3}</div>
            <div class="p-2 rounded-xl bg-slate-500/10 text-slate-400">${tr('م4', 'Q4')}: ${qCounts.q4}</div>
          </div>
        </div>
      </div>
    `;
  }

  /* ========================================================================
   * 5. DAILY PLANNING / SHUTDOWN RITUAL MODAL (SUNSAMA-STYLE)
   * ======================================================================== */
  function openDailyShutdownModal() {
    const overlay = document.getElementById('dailyShutdownModalOverlay');
    if (!overlay || !root.state) return;
    const today = E.getLocalIsoDate();
    const todayDone = root.state.tasks.filter((t) =>
      t.completed && (
        (t.completedAt && E.getLocalIsoDate(new Date(Number(t.completedAt))) === today) ||
        t.dueDate === today
      )
    ).length;
    const unfinished = root.state.tasks.filter((t) => !t.completed && (t.dueDate === today || (t.dueDate && t.dueDate < today)));
    const todaySessionsSec = (root.state.focusSessions || [])
      .filter((s) => E.getLocalIsoDate(new Date(Number(s.endedAt || 0))) === today)
      .reduce((sum, s) => sum + (Number(s.durationSec) || 0), 0);

    document.getElementById('shutdownStatsSummary').innerHTML = `
      <div class="p-3 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-center">
        <div class="text-xl font-extrabold text-emerald-500">${todayDone}</div>
        <div class="text-xs sm:text-sm text-slate-500">${E.escapeHtml(tr('مهام منجزة', 'Done Today'))}</div>
      </div>
      <div class="p-3 rounded-2xl bg-blue-500/10 border border-blue-500/20 text-center">
        <div class="text-xl font-extrabold font-mono text-blue-500">${E.formatHMS(todaySessionsSec)}</div>
        <div class="text-xs sm:text-sm text-slate-500">${E.escapeHtml(tr('تركيز اليوم', 'Focus Today'))}</div>
      </div>
      <div class="p-3 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-center">
        <div class="text-xl font-extrabold text-amber-500">${unfinished.length}</div>
        <div class="text-xs sm:text-sm text-slate-500">${E.escapeHtml(tr('غير مكتملة', 'Unfinished'))}</div>
      </div>
    `;

    const listEl = document.getElementById('shutdownUnfinishedList');
    if (listEl) {
      listEl.innerHTML = unfinished.length === 0
        ? `<div class="text-sm text-emerald-500 font-bold text-center py-3">🎉 ${E.escapeHtml(tr('أنجزت كل مهام اليوم! عمل رائع.', 'All today tasks completed! Awesome work.'))}</div>`
        : unfinished.map((t) => `
          <div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-[#131c31] text-sm">
            <span class="bidi-aware font-bold truncate">${E.escapeHtml(root.getTaskTitle(t))}</span>
            <button type="button" data-rollover-id="${t.id}" class="px-3 py-1 rounded-lg bg-blue-600/15 text-blue-600 dark:text-blue-400 hover:bg-blue-600 hover:text-white text-xs sm:text-sm font-bold shrink-0">${E.escapeHtml(tr('ترحيل للغد ⏭', 'Tomorrow ⏭'))}</button>
          </div>
        `).join('');
      listEl.querySelectorAll('[data-rollover-id]').forEach((b) => {
        b.addEventListener('click', () => {
          const id = b.getAttribute('data-rollover-id');
          const t = root.state.tasks.find((x) => x.id === id);
          if (t) {
            t.dueDate = E.addDaysIso(today, 1);
            t.updatedAt = Date.now();
            root.saveState();
            openDailyShutdownModal();
            root.renderApp();
          }
        });
      });
    }

    const savedRef = (root.state.dailyReflections && root.state.dailyReflections[today]) || {};
    document.getElementById('inputShutdownHighlight').value = savedRef.highlight || '';
    document.getElementById('selectShutdownEnergy').value = String(savedRef.energy || 4);

    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
  }

  function closeDailyShutdownModal() {
    const overlay = document.getElementById('dailyShutdownModalOverlay');
    if (overlay) {
      overlay.classList.add('hidden');
      overlay.classList.remove('flex');
    }
  }

  function rolloverAllUnfinishedToTomorrow() {
    const today = E.getLocalIsoDate();
    const tomorrow = E.addDaysIso(today, 1);
    let moved = 0;
    root.state.tasks.forEach((t) => {
      if (!t.completed && (t.dueDate === today || (t.dueDate && t.dueDate < today))) {
        t.dueDate = tomorrow;
        t.updatedAt = Date.now();
        moved++;
      }
    });
    if (moved > 0) {
      root.saveState();
      root.renderApp();
      openDailyShutdownModal();
      root.showToast(tr(`⏭ تم ترحيل ${moved} مهام إلى يوم غد`, `⏭ Rolled over ${moved} tasks to tomorrow`), 'success');
    }
  }

  function saveDailyShutdown() {
    const today = E.getLocalIsoDate();
    if (!root.state.dailyReflections) root.state.dailyReflections = {};
    root.state.dailyReflections[today] = {
      energy: Number(document.getElementById('selectShutdownEnergy').value) || 4,
      highlight: document.getElementById('inputShutdownHighlight').value.trim(),
      completedAt: Date.now()
    };
    root.saveState();
    closeDailyShutdownModal();
    if (typeof root.playChime === 'function') root.playChime('complete');
    root.showToast(tr('🌙 تم إغلاق اليوم وحفظ التقرير بنجاح!', '🌙 Daily shutdown saved!'), 'success');
  }

  /* ========================================================================
   * 6. GLOBAL COMMAND PALETTE (Ctrl+K / ⌘K) & KEYBOARD SHORTCUTS
   * ======================================================================== */
  function openCommandPalette() {
    const overlay = document.getElementById('commandPaletteOverlay');
    const inp = document.getElementById('inputCommandPalette');
    if (!overlay || !inp) return;
    inp.value = '';
    cmdSelectedIndex = 0;
    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
    renderCommandPaletteResults('');
    setTimeout(() => inp.focus(), 20);
  }

  function closeCommandPalette() {
    const overlay = document.getElementById('commandPaletteOverlay');
    if (overlay) {
      overlay.classList.add('hidden');
      overlay.classList.remove('flex');
    }
  }

  function renderCommandPaletteResults(queryStr) {
    const listEl = document.getElementById('commandPaletteList');
    if (!listEl || !root.state) return;
    const q = (queryStr || '').trim();
    const ql = q.toLowerCase();

    const baseActions = [
      { id: 'act_new_task', icon: '➕', label: tr('إنشاء مهمة جديدة', 'Create New Task'), hint: 'N', run: () => root.openTaskModal() },
      { id: 'act_shutdown', icon: '🌙', label: tr('طقوس إغلاق اليوم والترحيل للغد', 'Daily Shutdown & Rollover'), hint: '', run: () => openDailyShutdownModal() },
      { id: 'act_timer', icon: '⏱️', label: root.state.isTimerRunning ? tr('إيقاف مؤقت التركيز', 'Pause Focus Timer') : tr('تشغيل مؤقت التركيز', 'Start Focus Timer'), hint: 'Space', run: () => root.toggleTimerStartPause() },
      { id: 'act_zen', icon: '🧘', label: tr('تبديل وضع الهدوء (Zen Mode)', 'Toggle Zen Focus Mode'), hint: 'Z', run: () => root.toggleZenMode() },
      { id: 'act_sync', icon: '☁️', label: tr('مزامنة سحابية فورية الآن', 'Sync with Google Cloud Now'), hint: '', run: () => root.MunjizSync && root.MunjizSync.quickGoogleSignInOrSync() },
      { id: 'act_v_split', icon: '⚡', label: tr('الانتقال: مساحة الإنجاز', 'Go to: Workspace'), hint: '1', run: () => root.switchMainView('split') },
      { id: 'act_v_proj', icon: '📁', label: tr('الانتقال: المشاريع', 'Go to: Projects'), hint: '2', run: () => root.switchMainView('projects') },
      { id: 'act_v_goals', icon: '🏆', label: tr('الانتقال: الأهداف والنتائج (OKRs)', 'Go to: Goals & OKRs'), hint: '3', run: () => root.switchMainView('goals') },
      { id: 'act_v_gtd', icon: '📥', label: tr('الانتقال: تصفية الذهن (GTD)', 'Go to: GTD Inbox'), hint: '4', run: () => root.switchMainView('gtd') },
      { id: 'act_v_mat', icon: '🎯', label: tr('الانتقال: مصفوفة أيزنهاور', 'Go to: Eisenhower Matrix'), hint: '5', run: () => root.switchMainView('matrix') },
      { id: 'act_v_hab', icon: '🌱', label: tr('الانتقال: العادات', 'Go to: Habits'), hint: '6', run: () => root.switchMainView('habits') },
      { id: 'act_v_ana', icon: '📊', label: tr('الانتقال: التحليلات والتقارير', 'Go to: Analytics'), hint: '7', run: () => root.switchMainView('analytics') },
      { id: 'act_theme', icon: '🌓', label: tr('تبديل المظهر الليلي / النهاري', 'Toggle Dark / Light Theme'), hint: '', run: () => root.toggleTheme() },
      { id: 'act_lang', icon: '🌐', label: tr('تغيير اللغة (عربي / EN)', 'Switch Language (AR / EN)'), hint: '', run: () => root.toggleLanguage() }
    ];

    const taskItems = root.state.tasks.slice(0, 40).map((t) => ({
      id: 't_' + t.id,
      icon: t.completed ? '✅' : '🎯',
      label: root.getTaskTitle(t),
      hint: tr('تركيز على المهمة', 'Focus Task'),
      run: () => { root.focusOnTask(t.id); root.switchMainView('split'); }
    }));

    const projItems = (root.state.projects || []).map((p) => ({
      id: 'p_' + p.id,
      icon: p.icon || '📁',
      label: `${tr('مشروع:', 'Project:')} ${getProjectName(p)}`,
      hint: tr('فتح', 'Open'),
      run: () => { root.state.selectedProjectFilter = p.id; root.switchMainView('split'); }
    }));

    const allItems = [].concat(baseActions, projItems, taskItems);
    cmdFilteredActions = ql
      ? allItems.filter((item) => item.label.toLowerCase().includes(ql))
      : allItems.slice(0, 12);

    if (q) {
      cmdFilteredActions.unshift({
        id: 'act_smart_add',
        icon: '✨',
        label: `${tr('إضافة مهمة ذكية:', 'Smart Add Task:')} "${q}"`,
        hint: 'Enter',
        run: () => {
          root.createSmartTaskFromText(q);
        }
      });
    }

    if (cmdSelectedIndex >= cmdFilteredActions.length) cmdSelectedIndex = 0;

    listEl.innerHTML = cmdFilteredActions.map((item, idx) => `
      <button type="button" data-cmd-idx="${idx}" class="w-full px-4 py-3 rounded-xl flex items-center justify-between gap-3 text-start text-sm font-bold transition ${
        idx === cmdSelectedIndex
          ? 'bg-blue-600 text-white'
          : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#131c31]'
      }">
        <span class="flex items-center gap-2.5 min-w-0 truncate">
          <span>${item.icon}</span>
          <span class="truncate">${E.escapeHtml(item.label)}</span>
        </span>
        ${item.hint ? `<span class="text-xs font-mono px-2 py-0.5 rounded bg-black/15 shrink-0">${E.escapeHtml(item.hint)}</span>` : ''}
      </button>
    `).join('');

    if (listEl.dataset.delegatedBound !== '1') {
      listEl.dataset.delegatedBound = '1';
      listEl.addEventListener('click', (ev) => {
        const b = ev.target && ev.target.closest ? ev.target.closest('[data-cmd-idx]') : null;
        if (!b) return;
        const i = Number(b.getAttribute('data-cmd-idx'));
        const act = cmdFilteredActions[i];
        closeCommandPalette();
        if (act) act.run();
      });
    }
  }

  function initGlobalKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const overlay = document.getElementById('commandPaletteOverlay');
        if (overlay && !overlay.classList.contains('hidden')) closeCommandPalette();
        else openCommandPalette();
        return;
      }

      const cmdOverlay = document.getElementById('commandPaletteOverlay');
      if (cmdOverlay && !cmdOverlay.classList.contains('hidden')) {
        if (e.key === 'Escape') { closeCommandPalette(); return; }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          cmdSelectedIndex = (cmdSelectedIndex + 1) % Math.max(1, cmdFilteredActions.length);
          renderCommandPaletteResults(document.getElementById('inputCommandPalette')?.value || '');
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          cmdSelectedIndex = (cmdSelectedIndex - 1 + Math.max(1, cmdFilteredActions.length)) % Math.max(1, cmdFilteredActions.length);
          renderCommandPaletteResults(document.getElementById('inputCommandPalette')?.value || '');
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const act = cmdFilteredActions[cmdSelectedIndex];
          closeCommandPalette();
          if (act) act.run();
          return;
        }
      }

      if (e.key === 'Escape') {
        if (typeof root.closeUrgeShieldModal === 'function') {
          const urgeEl = document.getElementById('urgeShieldModalOverlay');
          if (urgeEl && !urgeEl.classList.contains('hidden')) root.closeUrgeShieldModal(false);
        }
        ['taskModalOverlay', 'projectModalOverlay', 'goalModalOverlay', 'dailyShutdownModalOverlay', 'weeklyReviewModalOverlay', 'driveModalOverlay', 'categoryModalOverlay', 'pwaInstallModalOverlay'].forEach((id) => {
          const el = document.getElementById(id);
          if (el && !el.classList.contains('hidden')) {
            el.classList.add('hidden');
            el.classList.remove('flex');
          }
        });
        return;
      }

      if (e.repeat) return;

      const tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
      if (['input', 'textarea', 'select'].includes(tag) || (document.activeElement && document.activeElement.isContentEditable)) {
        return;
      }

      const modalIds = [
        'taskModalOverlay',
        'projectModalOverlay',
        'goalModalOverlay',
        'dailyShutdownModalOverlay',
        'urgeShieldModalOverlay',
        'weeklyReviewModalOverlay',
        'driveModalOverlay',
        'categoryModalOverlay',
        'pwaInstallModalOverlay',
        'commandPaletteOverlay'
      ];
      const hasOpenModal = modalIds.some((id) => {
        const el = document.getElementById(id);
        return el && !el.classList.contains('hidden');
      });
      if (hasOpenModal) return;

      const noMods = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (!noMods) return;

      if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        root.openTaskModal();
      } else if (e.key === ' ') {
        if (['button', 'a'].includes(tag)) return;
        e.preventDefault();
        root.toggleTimerStartPause();
      } else if (e.key.toLowerCase() === 'z') {
        e.preventDefault();
        root.toggleZenMode();
      } else if (e.key === '1') root.switchMainView('split');
      else if (e.key === '2') root.switchMainView('projects');
      else if (e.key === '3') root.switchMainView('goals');
      else if (e.key === '4') root.switchMainView('gtd');
      else if (e.key === '5') root.switchMainView('matrix');
      else if (e.key === '6') root.switchMainView('habits');
      else if (e.key === '7') root.switchMainView('analytics');
    });
  }

  root.MunjizPro = {
    recordDeletionTombstone,
    pushUndo,
    getProjectName,
    getGoalTitle,
    getPriorityBadge,
    renderKanbanBoard,
    moveTaskKanbanStatus,
    renderWeeklyPlanner,
    setProjectStatusFilter,
    renderProjectsModule,
    openProjectModal,
    closeProjectModal,
    addDraftMilestoneInModal,
    handleProjectModalSave,
    deleteProject,
    setGoalAreaFilter,
    renderGoalsModule,
    openGoalModal,
    closeGoalModal,
    addDraftKrInModal,
    handleGoalModalSave,
    deleteGoal,
    renderAnalyticsModule,
    openDailyShutdownModal,
    closeDailyShutdownModal,
    rolloverAllUnfinishedToTomorrow,
    saveDailyShutdown,
    openCommandPalette,
    closeCommandPalette,
    renderCommandPaletteResults,
    initGlobalKeyboardShortcuts
  };
}(typeof globalThis !== 'undefined' ? globalThis : window));
