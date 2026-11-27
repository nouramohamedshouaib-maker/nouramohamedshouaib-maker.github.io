/* ==========================================================================
 * MUNJIZ PRO ENGINE (munjiz-engine.js)
 * Core Domain Models, Calendar-Accurate Habits, NLP Quick-Add, OKRs,
 * Recurrence, Schedule Analysis, Tombstones & Two-Way Smart Sync Merge.
 * Runs identically in Browser (global window.MunjizEngine) & Node.js tests.
 * ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MunjizEngine = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEMA_VERSION = 16;
  const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

  function uid(prefix) {
    const p = prefix || 'id';
    return `${p}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function getLocalIsoDate(dateInput) {
    const d = dateInput instanceof Date ? dateInput : (dateInput ? new Date(dateInput) : new Date());
    if (Number.isNaN(d.getTime())) return getLocalIsoDate(new Date());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function parseIsoDateLocal(isoStr) {
    if (!isoStr || typeof isoStr !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoStr.trim());
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function addDaysIso(isoStr, days) {
    const base = parseIsoDateLocal(isoStr) || parseIsoDateLocal(getLocalIsoDate());
    base.setDate(base.getDate() + Number(days || 0));
    return getLocalIsoDate(base);
  }

  function getWeekDatesIso(weekOffset, startOnSaturday) {
    const offset = Number(weekOffset || 0);
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const dow = today.getDay(); // 0=Sun..6=Sat
    const startDow = startOnSaturday ? 6 : 1; // Sat or Mon
    const diffToStart = (dow - startDow + 7) % 7;
    const weekStart = new Date(today);
    weekStart.setDate(today.getDate() - diffToStart + offset * 7);
    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart);
      d.setDate(weekStart.getDate() + i);
      days.push(getLocalIsoDate(d));
    }
    return days;
  }

  function timeStrToMins(str) {
    if (!str || typeof str !== 'string') return null;
    const m = /^(\d{1,2}):(\d{2})$/.exec(str.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  }

  function minsToTimeStr(totalMins) {
    const clamped = ((Math.floor(Number(totalMins) || 0) % 1440) + 1440) % 1440;
    const h = Math.floor(clamped / 60);
    const m = clamped % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function calcDurationMins(start, end) {
    const sm = timeStrToMins(start);
    const em = timeStrToMins(end);
    if (sm === null || em === null) return 30;
    const diff = em - sm;
    return diff > 0 ? diff : 30;
  }

  function addMinutesToTimeStr(start, mins) {
    const sm = timeStrToMins(start);
    if (sm === null) return '09:45';
    const dur = Math.max(1, Number(mins) || 30);
    const em = Math.min(23 * 60 + 59, sm + dur);
    return minsToTimeStr(em);
  }

  function formatMMSS(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function formatHMS(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const QUADRANT_TO_PRIORITY = { q1: 'p1', q2: 'p2', q3: 'p3', q4: 'p4' };
  const PRIORITY_TO_QUADRANT = { p1: 'q1', p2: 'q2', p3: 'q3', p4: 'q4' };

  function buildDefaultData(todayIso) {
    const today = todayIso || getLocalIsoDate();
    const tomorrow = addDaysIso(today, 1);
    const nextWeek = addDaysIso(today, 7);
    const nextMonth = addDaysIso(today, 30);
    const now = Date.now();

    const defaultCategories = [
      { id: 'Work', nameEn: 'Work', nameAr: 'العمل', color: '#2563eb' },
      { id: 'Study', nameEn: 'Study', nameAr: 'الدراسة', color: '#0284c7' },
      { id: 'Personal', nameEn: 'Personal', nameAr: 'شخصي', color: '#10b981' },
      { id: 'Health', nameEn: 'Health', nameAr: 'الصحة', color: '#f59e0b' }
    ];

    const defaultGoals = [
      {
        id: 'goal_default_1',
        title: 'مضاعفة الإنتاجية وبناء نظام عمل منظم وهادئ',
        titleAr: 'مضاعفة الإنتاجية وبناء نظام عمل منظم وهادئ',
        titleEn: 'Double Focus Output with a Calm, Systematic Workflow',
        description: 'ربط المشاريع اليومية بأهداف ربع سنوية واضحة وقابلة للقياس',
        descriptionAr: 'ربط المشاريع اليومية بأهداف ربع سنوية واضحة وقابلة للقياس',
        descriptionEn: 'Align daily execution and projects to measurable quarterly outcomes',
        area: 'Work',
        horizon: 'Q4 2026',
        targetDate: nextMonth,
        status: 'on_track',
        color: '#2563eb',
        icon: '🚀',
        keyResults: [
          {
            id: 'kr_default_1',
            title: 'إنجاز مشروع تطوير النظام الأساسي بنسبة 100%',
            titleAr: 'إنجاز مشروع تطوير النظام الأساسي بنسبة 100%',
            titleEn: 'Complete Core System Launch Project (100%)',
            metricType: 'auto_project',
            startValue: 0,
            currentValue: 0,
            targetValue: 100,
            unit: '%',
            linkedProjectId: 'proj_default_1',
            updatedAt: now
          },
          {
            id: 'kr_default_2',
            title: 'تخصيص 20 ساعة عمل عميق بدون مشتتات',
            titleAr: 'تخصيص 20 ساعة عمل عميق بدون مشتتات',
            titleEn: 'Log 20 hours of distraction-free Deep Work',
            metricType: 'hours',
            startValue: 0,
            currentValue: 6,
            targetValue: 20,
            unit: 'h',
            linkedProjectId: null,
            updatedAt: now
          }
        ],
        checkIns: [],
        createdAt: now,
        updatedAt: now
      }
    ];

    const defaultProjects = [
      {
        id: 'proj_default_1',
        name: 'خطة الإنجاز الاستراتيجية',
        nameAr: 'خطة الإنجاز الاستراتيجية',
        nameEn: 'Strategic Execution Plan',
        description: 'إدارة المهام ذات الأولوية القصوى وجلسات العمل العميق الأسبوعية',
        descriptionAr: 'إدارة المهام ذات الأولوية القصوى وجلسات العمل العميق الأسبوعية',
        descriptionEn: 'Manage top-priority deliverables and weekly deep work blocks',
        color: '#2563eb',
        icon: '📌',
        status: 'active',
        startDate: today,
        targetDate: nextWeek,
        goalId: 'goal_default_1',
        milestones: [
          { id: 'ms_1', title: 'تحديد الأولويات وتفريغ الذهن', titleAr: 'تحديد الأولويات وتفريغ الذهن', titleEn: 'Brain dump & priority triage', done: true, dueDate: today },
          { id: 'ms_2', title: 'إتمام جلسات التركيز الأساسية', titleAr: 'إتمام جلسات التركيز الأساسية', titleEn: 'Complete core deep-work blocks', done: false, dueDate: nextWeek }
        ],
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'proj_default_2',
        name: 'التطوير الذاتي والروتين',
        nameAr: 'التطوير الذاتي والروتين',
        nameEn: 'Personal Growth & Routines',
        description: 'تخطيط الأسبوع، القراءة، وبناء العادات المستدامة',
        descriptionAr: 'تخطيط الأسبوع، القراءة، وبناء العادات المستدامة',
        descriptionEn: 'Weekly planning, reading, and sustainable routines',
        color: '#10b981',
        icon: '🌱',
        status: 'active',
        startDate: today,
        targetDate: nextMonth,
        goalId: null,
        milestones: [],
        createdAt: now,
        updatedAt: now
      }
    ];

    const defaultTasks = [
      {
        id: 'task_1700000000001',
        title: 'جلسة عمل عميق: إنهاء المهمة الأساسية لليوم',
        titleAr: 'جلسة عمل عميق: إنهاء المهمة الأساسية لليوم',
        titleEn: 'Deep Work Block: Complete Today’s Core Priority',
        notes: 'تطبيق قاعدة الدقيقتين للبدء فوراً وتجهيز المكتب بدون مشتتات',
        notesAr: 'تطبيق قاعدة الدقيقتين للبدء فوراً وتجهيز المكتب بدون مشتتات',
        notesEn: 'Apply the 2-Minute Rule to start immediately in a distraction-free workspace',
        dueDate: today,
        startTime: '09:00',
        endTime: '09:45',
        durationMins: 45,
        category: 'Work',
        color: '#2563eb',
        quadrant: 'q1',
        priority: 'p1',
        kanbanStatus: 'in_progress',
        projectId: 'proj_default_1',
        goalId: 'goal_default_1',
        gtdList: 'next',
        gtdContext: '@deep-work',
        tags: ['تركيز'],
        recurrence: 'none',
        dependsOn: [],
        subtasks: [
          { id: 'st_1', text: 'إغلاق كافة الإشعارات ووضع الهاتف بعيداً', textAr: 'إغلاق كافة الإشعارات ووضع الهاتف بعيداً', textEn: 'Mute all notifications and place phone in another room', done: true },
          { id: 'st_2', text: 'البدء بأول دقيقتين لكسر حاجز التسويف', textAr: 'البدء بأول دقيقتين لكسر حاجز التسويف', textEn: 'Start with the first 2 minutes to beat procrastination', done: false },
          { id: 'st_3', text: 'مراجعة المخرجات النهائية', textAr: 'مراجعة المخرجات النهائية', textEn: 'Review final deliverables', done: false }
        ],
        trackedSeconds: 0,
        completed: false,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'task_1700000000002',
        title: 'تخطيط الأسبوع ومراجعة الأهداف الاستراتيجية',
        titleAr: 'تخطيط الأسبوع ومراجعة الأهداف الاستراتيجية',
        titleEn: 'Weekly Planning & Strategic Goals Review',
        notes: 'مربع 2 (هام وغير عاجل) لبناء الإنتاجية طويلة المدى',
        notesAr: 'مربع 2 (هام وغير عاجل) لبناء الإنتاجية طويلة المدى',
        notesEn: 'Quadrant 2 (Important & Not Urgent) for long-term effectiveness',
        dueDate: today,
        startTime: '11:00',
        endTime: '11:45',
        durationMins: 45,
        category: 'Personal',
        color: '#3b82f6',
        quadrant: 'q2',
        priority: 'p2',
        kanbanStatus: 'todo',
        projectId: 'proj_default_2',
        goalId: 'goal_default_1',
        gtdList: 'next',
        gtdContext: '@computer',
        tags: ['تخطيط'],
        recurrence: 'weekly',
        dependsOn: [],
        subtasks: [
          { id: 'st_4', text: 'تصفية صندوق الوارد بالكامل', textAr: 'تصفية صندوق الوارد بالكامل', textEn: 'Clarify GTD Inbox to zero', done: false }
        ],
        trackedSeconds: 0,
        completed: false,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'task_1700000000003',
        title: 'فكرة: إعداد قالب أتمتة للتقارير الشهرية',
        titleAr: 'فكرة: إعداد قالب أتمتة للتقارير الشهرية',
        titleEn: 'Idea: Build automated monthly reporting template',
        notes: 'تحتاج إلى تصفية في معالج التصفية والتوضيح',
        notesAr: 'تحتاج إلى تصفية في معالج التصفية والتوضيح',
        notesEn: 'Needs clarification in the GTD Clarify Wizard',
        dueDate: tomorrow,
        startTime: '13:00',
        endTime: '13:30',
        durationMins: 30,
        category: 'Work',
        color: '#0284c7',
        quadrant: 'q2',
        priority: 'p2',
        kanbanStatus: 'backlog',
        projectId: 'proj_default_1',
        goalId: null,
        gtdList: 'inbox',
        gtdContext: '@computer',
        tags: [],
        recurrence: 'none',
        dependsOn: [],
        subtasks: [],
        trackedSeconds: 0,
        completed: false,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'task_1700000000004',
        title: 'الرد على الرسائل الروتينية وتفويض المهام الفرعية',
        titleAr: 'الرد على الرسائل الروتينية وتفويض المهام الفرعية',
        titleEn: 'Reply to routine messages & delegate minor tasks',
        notes: 'مربع 3 — عاجل وغير هام',
        notesAr: 'مربع 3 — عاجل وغير هام',
        notesEn: 'Quadrant 3 — Urgent & Not Important',
        dueDate: today,
        startTime: '14:30',
        endTime: '14:50',
        durationMins: 20,
        category: 'Work',
        color: '#f59e0b',
        quadrant: 'q3',
        priority: 'p3',
        kanbanStatus: 'review',
        projectId: 'proj_default_1',
        goalId: null,
        gtdList: 'waiting',
        gtdContext: '@phone',
        tags: ['تواصل'],
        recurrence: 'daily',
        dependsOn: [],
        subtasks: [],
        trackedSeconds: 0,
        completed: false,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      }
    ];

    const hPos1History = {};
    for (let i = 0; i < 5; i++) hPos1History[addDaysIso(today, -i)] = true;
    const hPos2History = {};
    for (let i = 0; i < 3; i++) hPos2History[addDaysIso(today, -i)] = true;
    const hNeg1History = {};
    for (let i = 0; i < 4; i++) hNeg1History[addDaysIso(today, -i)] = true;
    const hNeg2History = {};
    for (let i = 0; i < 2; i++) hNeg2History[addDaysIso(today, -i)] = true;

    const defaultHabits = [
      {
        id: 'hab_pos_1',
        type: 'build',
        anchor: 'بعد شرب قهوة الصباح أو صلاة العشاء',
        anchorEn: 'After drinking morning coffee or evening prayer',
        title: 'قراءة كتاب مفيد وتطوير الذات',
        titleEn: 'Read an insightful book for self-growth',
        identity: 'أنا شخص قارئ ومثقف يطور عقله يومياً',
        identityEn: 'I am a lifelong reader who sharpens my mind daily',
        law1Obvious: 'وضع الكتاب مفتوحاً على المكتب أو الوسادة صباحاً (الساعة 8 مساءً)',
        law1ObviousEn: 'Place the book open on my desk/pillow in the morning (for 8:00 PM)',
        law2Attractive: 'الاستمتاع بمشروبي المفضل فقط أثناء جلسة القراءة',
        law2AttractiveEn: 'Enjoy my favorite drink exclusively during reading time',
        law3Easy: 'سأفتح الكتاب وأقرأ صفحة واحدة فقط (دقيقتين)',
        law3EasyEn: 'Open the book and read just 1 page (2 minutes)',
        law4Satisfying: 'تعليم اليوم في متتبع السلسلة فوراً كتصويت لهويتي الجديدة',
        law4SatisfyingEn: 'Check off today in the tracker immediately as a vote for my new identity',
        targetPerWeek: 7,
        historyByDate: hPos1History,
        streak: 5,
        bestStreak: 5,
        updatedAt: now
      },
      {
        id: 'hab_pos_2',
        type: 'build',
        anchor: 'بعد انتهاء الدوام والعودة للمنزل مباشرة',
        anchorEn: 'Right after finishing work and returning home',
        title: 'المشي الرياضي وتجديد الطاقة البدنية',
        titleEn: 'Brisk walking & physical energy renewal',
        identity: 'أنا شخص رياضي نشيط يهتم بصحته ولياقته',
        identityEn: 'I am an active, energetic person who prioritizes fitness',
        law1Obvious: 'تجهيز الحذاء الرياضي وزجاجة الماء بجانب الباب من الليل (الساعة 6 مساءً)',
        law1ObviousEn: 'Prepare running shoes & water bottle by the door the night before (6:00 PM)',
        law2Attractive: 'لن أستمع إلى برنامجي الصوتي المفضل إلا وأنا أمشي',
        law2AttractiveEn: 'Listen to my favorite podcast only while walking',
        law3Easy: 'ارتداء الحذاء الرياضي والمشي دقيقتين فقط كبداية',
        law3EasyEn: 'Put on running shoes and walk for just 2 minutes',
        law4Satisfying: 'متابعة السلسلة اليومية والشعور بالحيوية والإنجاز',
        law4SatisfyingEn: 'Track the daily streak and celebrate the energy boost',
        targetPerWeek: 5,
        historyByDate: hPos2History,
        streak: 3,
        bestStreak: 3,
        updatedAt: now
      },
      {
        id: 'hab_neg_1',
        type: 'break',
        title: 'التخلص من تضييع الوقت على الهاتف أثناء العمل',
        titleEn: 'Stop doomscrolling on phone & social media during work',
        replacement: 'شرب كوب ماء، أخذ 3 أنفاس عميقة، والعمل دقيقتين',
        replacementEn: 'Drink water, take 3 deep breaths, and work for 2 minutes',
        law1Invisible: 'أترك الهاتف في غرفة أخرى تماماً أثناء جلسات العمل العميق',
        law1InvisibleEn: 'Leave the phone in another room during deep work blocks',
        law3Difficult: 'حذف التطبيقات المشتتة وجعل الدخول يتطلب كتابة كلمة المرور من المتصفح',
        law3DifficultEn: 'Delete distracting apps and require manual browser password login',
        law4Unsatisfying: 'أنا شخص متحكم في انتباهي + شريك محاسبة أشاركه تقرير وقت الشاشة',
        law4UnsatisfyingEn: 'I own my attention + share screen-time report with Accountability Partner',
        targetPerWeek: 7,
        historyByDate: hNeg1History,
        streak: 4,
        bestStreak: 4,
        urgesResisted: 7,
        updatedAt: now
      },
      {
        id: 'hab_neg_2',
        type: 'break',
        title: 'الإقلاع عن الإسراف في تناول الحلويات والسكريات ليلاً',
        titleEn: 'Quit late-night sweets and refined sugar cravings',
        replacement: 'تناول ثمرة فاكهة أو كوب شاي أعشاب دافئ',
        replacementEn: 'Have a piece of fresh fruit or warm herbal tea',
        law1Invisible: 'لا أشتري الحلويات ولا أضعها أمام عيني على طاولة المطبخ',
        law1InvisibleEn: 'Do not buy or leave sweets visible on kitchen counters',
        law3Difficult: 'عدم الاحتفاظ بأي سكريات جاهزة في غرفة المعيشة أو المكتب',
        law3DifficultEn: 'Keep zero processed sweets in the living room or office desk',
        law4Unsatisfying: 'أنا شخص صحي يحترم جسده + التزام مع شريك محاسبة في المنزل',
        law4UnsatisfyingEn: 'I nourish my body + commitment contract with family partner',
        targetPerWeek: 7,
        historyByDate: hNeg2History,
        streak: 2,
        bestStreak: 2,
        urgesResisted: 3,
        updatedAt: now
      }
    ];

    return {
      defaultCategories,
      defaultGoals,
      defaultProjects,
      defaultTasks,
      defaultHabits
    };
  }

  function normalizeTask(t, defaultTasksRef) {
    if (!t || typeof t !== 'object') t = {};
    const defs = Array.isArray(defaultTasksRef) ? defaultTasksRef : [];
    const defMatch = defs.find((d) => d.id === t.id);

    const startTime = t.startTime || '09:00';
    const rawDuration = Number(t.durationMins);
    const durationMins = Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.round(rawDuration)
      : calcDurationMins(startTime, t.endTime || '09:45');
    const endTime = t.endTime || addMinutesToTimeStr(startTime, durationMins);

    const quadrant = ['q1', 'q2', 'q3', 'q4'].includes(t.quadrant) ? t.quadrant : 'q1';
    const priority = ['p1', 'p2', 'p3', 'p4'].includes(t.priority)
      ? t.priority
      : (QUADRANT_TO_PRIORITY[quadrant] || 'p2');
    const completed = Boolean(t.completed);
    const gtdList = ['inbox', 'next', 'projects', 'waiting', 'someday', 'reference'].includes(t.gtdList)
      ? t.gtdList
      : 'next';

    let kanbanStatus = t.kanbanStatus;
    if (!['backlog', 'todo', 'in_progress', 'review', 'done'].includes(kanbanStatus)) {
      if (completed) kanbanStatus = 'done';
      else if (gtdList === 'inbox' || gtdList === 'someday') kanbanStatus = 'backlog';
      else if (gtdList === 'waiting') kanbanStatus = 'review';
      else kanbanStatus = 'todo';
    }
    if (completed && kanbanStatus !== 'done') kanbanStatus = 'done';
    if (!completed && kanbanStatus === 'done') kanbanStatus = 'todo';

    const subtasks = Array.isArray(t.subtasks)
      ? t.subtasks.map((s) => {
          const defSub = defMatch && Array.isArray(defMatch.subtasks)
            ? defMatch.subtasks.find((ds) => ds.id === s.id)
            : null;
          const text = s.text || s.textAr || s.textEn || '';
          return {
            id: s.id || uid('st'),
            text,
            textAr: s.textAr || text,
            textEn: s.textEn || (defSub ? defSub.textEn : text),
            done: Boolean(s.done)
          };
        })
      : [];

    const now = Date.now();
    return {
      id: t.id || uid('task'),
      title: t.title || t.titleAr || t.titleEn || 'مهمة بدون عنوان',
      titleAr: t.titleAr || t.title || t.titleEn || 'مهمة بدون عنوان',
      titleEn: t.titleEn || (defMatch ? defMatch.titleEn : t.title || ''),
      notes: t.notes || t.notesAr || '',
      notesAr: t.notesAr || t.notes || '',
      notesEn: t.notesEn || (defMatch ? defMatch.notesEn : t.notes || ''),
      dueDate: typeof t.dueDate === 'string' ? t.dueDate : (defMatch && defMatch.dueDate ? defMatch.dueDate : ''),
      startTime,
      endTime,
      durationMins,
      category: t.category || 'Work',
      color: t.color || '#2563eb',
      quadrant,
      priority,
      kanbanStatus,
      projectId: t.projectId || null,
      goalId: t.goalId || null,
      gtdList,
      gtdContext: t.gtdContext || '@computer',
      tags: Array.isArray(t.tags) ? t.tags.map(String).filter(Boolean) : [],
      recurrence: ['none', 'daily', 'weekdays', 'arab_workdays', 'weekly', 'monthly'].includes(t.recurrence)
        ? t.recurrence
        : 'none',
      recurrenceSpawnedFor: t.recurrenceSpawnedFor || null,
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.filter(Boolean) : [],
      subtasks,
      trackedSeconds: Math.max(0, Number(t.trackedSeconds) || 0),
      completed,
      completedAt: completed ? (Number(t.completedAt) || now) : null,
      createdAt: Number(t.createdAt) || now,
      updatedAt: Number(t.updatedAt) || Number(t.createdAt) || now
    };
  }

  function computeHabitStreak(historyByDate, todayIso) {
    const map = historyByDate && typeof historyByDate === 'object' ? historyByDate : {};
    const today = todayIso || getLocalIsoDate();
    const yesterday = addDaysIso(today, -1);

    let cursor = map[today] ? today : (map[yesterday] ? yesterday : null);
    if (!cursor) return 0;

    let streak = 0;
    while (map[cursor]) {
      streak++;
      cursor = addDaysIso(cursor, -1);
      if (streak > 3650) break;
    }
    return streak;
  }

  function normalizeHabit(h, defaultHabitsRef, referenceDateIso) {
    if (!h || typeof h !== 'object') h = {};
    const defs = Array.isArray(defaultHabitsRef) ? defaultHabitsRef : [];
    const defH = defs.find((d) => d.id === h.id);
    const today = getLocalIsoDate();
    const refIso = referenceDateIso || today;
    const base = Object.assign({}, defH || {}, h);

    let historyByDate = {};
    if (h.historyByDate && typeof h.historyByDate === 'object' && Object.keys(h.historyByDate).length > 0) {
      Object.keys(h.historyByDate).forEach((k) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(k) && h.historyByDate[k]) {
          historyByDate[k] = true;
        }
      });
    } else if (Array.isArray(h.completedDates) && h.completedDates.length > 0) {
      h.completedDates.forEach((d) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(d))) historyByDate[String(d)] = true;
      });
    } else if (h.history && typeof h.history === 'object') {
      // Migrate legacy index-based { 0: true, 1: true, ... } cleanly
      Object.keys(h.history).forEach((idxStr) => {
        const idx = Number(idxStr);
        if (Number.isInteger(idx) && idx >= 0 && idx <= 60 && h.history[idxStr]) {
          historyByDate[addDaysIso(refIso, -idx)] = true;
        }
      });
    } else if (defH && defH.historyByDate) {
      historyByDate = Object.assign({}, defH.historyByDate);
    }

    const streak = computeHabitStreak(historyByDate, today);
    const bestStreak = Math.max(Number(base.bestStreak) || 0, Number(base.streak) || 0, streak);
    const now = Date.now();

    return {
      ...base,
      id: base.id || uid(base.type === 'break' ? 'hab_neg' : 'hab_pos'),
      type: base.type === 'break' ? 'break' : 'build',
      targetPerWeek: Math.min(7, Math.max(1, Number(base.targetPerWeek) || 7)),
      historyByDate,
      streak,
      bestStreak,
      urgesResisted: Math.max(0, Number(base.urgesResisted) || 0),
      updatedAt: Number(base.updatedAt) || now
    };
  }

  function normalizeProject(p) {
    if (!p || typeof p !== 'object') p = {};
    const now = Date.now();
    return {
      id: p.id || uid('proj'),
      name: p.name || p.nameAr || p.nameEn || 'مشروع جديد',
      nameAr: p.nameAr || p.name || p.nameEn || 'مشروع جديد',
      nameEn: p.nameEn || p.name || p.nameAr || 'New Project',
      description: p.description || p.descriptionAr || '',
      descriptionAr: p.descriptionAr || p.description || '',
      descriptionEn: p.descriptionEn || p.description || '',
      color: p.color || '#2563eb',
      icon: p.icon || '📁',
      status: ['active', 'on_hold', 'completed', 'archived'].includes(p.status) ? p.status : 'active',
      startDate: typeof p.startDate === 'string' ? p.startDate : getLocalIsoDate(),
      targetDate: typeof p.targetDate === 'string' ? p.targetDate : '',
      goalId: p.goalId || null,
      milestones: Array.isArray(p.milestones)
        ? p.milestones.map((m) => ({
            id: m.id || uid('ms'),
            title: m.title || m.titleAr || m.titleEn || '',
            titleAr: m.titleAr || m.title || '',
            titleEn: m.titleEn || m.title || '',
            done: Boolean(m.done),
            dueDate: m.dueDate || ''
          }))
        : [],
      createdAt: Number(p.createdAt) || now,
      updatedAt: Number(p.updatedAt) || Number(p.createdAt) || now
    };
  }

  function normalizeGoal(g) {
    if (!g || typeof g !== 'object') g = {};
    const now = Date.now();
    return {
      id: g.id || uid('goal'),
      title: g.title || g.titleAr || g.titleEn || 'هدف استراتيجي',
      titleAr: g.titleAr || g.title || g.titleEn || 'هدف استراتيجي',
      titleEn: g.titleEn || g.title || g.titleAr || 'Strategic Goal',
      description: g.description || g.descriptionAr || '',
      descriptionAr: g.descriptionAr || g.description || '',
      descriptionEn: g.descriptionEn || g.description || '',
      area: g.area || 'Work',
      horizon: g.horizon || 'Q4 2026',
      targetDate: typeof g.targetDate === 'string' ? g.targetDate : '',
      status: ['on_track', 'at_risk', 'behind', 'achieved'].includes(g.status) ? g.status : 'on_track',
      color: g.color || '#2563eb',
      icon: g.icon || '🎯',
      keyResults: Array.isArray(g.keyResults)
        ? g.keyResults.map((kr) => ({
            id: kr.id || uid('kr'),
            title: kr.title || kr.titleAr || kr.titleEn || '',
            titleAr: kr.titleAr || kr.title || '',
            titleEn: kr.titleEn || kr.title || '',
            metricType: ['number', 'percent', 'currency', 'hours', 'auto_project', 'auto_tasks', 'auto_focus_hours'].includes(kr.metricType)
              ? kr.metricType
              : 'number',
            startValue: Number(kr.startValue) || 0,
            currentValue: Number(kr.currentValue) || 0,
            targetValue: Number(kr.targetValue) !== 0 && !Number.isNaN(Number(kr.targetValue)) ? Number(kr.targetValue) : 100,
            unit: kr.unit || '%',
            linkedProjectId: kr.linkedProjectId || null,
            updatedAt: Number(kr.updatedAt) || now
          }))
        : [],
      checkIns: Array.isArray(g.checkIns) ? g.checkIns.slice(0, 50) : [],
      createdAt: Number(g.createdAt) || now,
      updatedAt: Number(g.updatedAt) || Number(g.createdAt) || now
    };
  }

  function computeProjectStats(project, tasks) {
    const projTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => t.projectId === project.id);
    const totalTasks = projTasks.length;
    const doneTasks = projTasks.filter((t) => t.completed).length;
    const milestones = Array.isArray(project.milestones) ? project.milestones : [];
    const doneMilestones = milestones.filter((m) => m.done).length;
    const totalUnits = totalTasks + milestones.length;
    const doneUnits = doneTasks + doneMilestones;
    const progressPct = project.status === 'completed'
      ? 100
      : (totalUnits > 0 ? Math.round((doneUnits / totalUnits) * 100) : 0);
    const trackedSeconds = projTasks.reduce((sum, t) => sum + (Number(t.trackedSeconds) || 0), 0);
    const plannedMins = projTasks.reduce((sum, t) => sum + (Number(t.durationMins) || 0), 0);

    return {
      totalTasks,
      doneTasks,
      totalMilestones: milestones.length,
      doneMilestones,
      progressPct,
      trackedSeconds,
      plannedMins
    };
  }

  function computeKeyResultProgress(kr, state) {
    const tasks = Array.isArray(state && state.tasks) ? state.tasks : [];
    const projects = Array.isArray(state && state.projects) ? state.projects : [];

    if (kr.metricType === 'auto_project' && kr.linkedProjectId) {
      const proj = projects.find((p) => p.id === kr.linkedProjectId);
      if (proj) {
        const stats = computeProjectStats(proj, tasks);
        return {
          pct: stats.progressPct,
          currentDisplay: stats.progressPct,
          targetDisplay: 100,
          unit: '%'
        };
      }
    }

    if (kr.metricType === 'auto_tasks') {
      const scoped = kr.linkedProjectId
        ? tasks.filter((t) => t.projectId === kr.linkedProjectId)
        : tasks;
      const done = scoped.filter((t) => t.completed).length;
      const target = Math.max(1, Number(kr.targetValue) || scoped.length || 1);
      const pct = Math.min(100, Math.max(0, Math.round((done / target) * 100)));
      return { pct, currentDisplay: done, targetDisplay: target, unit: kr.unit || 'tasks' };
    }

    if (kr.metricType === 'auto_focus_hours') {
      const scoped = kr.linkedProjectId
        ? tasks.filter((t) => t.projectId === kr.linkedProjectId)
        : tasks;
      const hours = Number((scoped.reduce((s, t) => s + (Number(t.trackedSeconds) || 0), 0) / 3600).toFixed(1));
      const target = Math.max(1, Number(kr.targetValue) || 10);
      const pct = Math.min(100, Math.max(0, Math.round((hours / target) * 100)));
      return { pct, currentDisplay: hours, targetDisplay: target, unit: 'h' };
    }

    const start = Number(kr.startValue) || 0;
    const curr = Number(kr.currentValue) || 0;
    const target = Number(kr.targetValue);
    if (!Number.isFinite(target) || target === start) {
      return { pct: curr >= target ? 100 : 0, currentDisplay: curr, targetDisplay: target || 100, unit: kr.unit || '' };
    }
    const rawPct = ((curr - start) / (target - start)) * 100;
    const pct = Math.min(100, Math.max(0, Math.round(rawPct)));
    return { pct, currentDisplay: curr, targetDisplay: target, unit: kr.unit || '' };
  }

  function computeGoalProgress(goal, state) {
    if (!goal) return 0;
    const krs = Array.isArray(goal.keyResults) ? goal.keyResults : [];
    if (krs.length === 0) {
      return goal.status === 'achieved' ? 100 : 0;
    }
    const sum = krs.reduce((acc, kr) => acc + computeKeyResultProgress(kr, state).pct, 0);
    return Math.round(sum / krs.length);
  }

  /**
   * Smart Natural Language Quick-Add Parser (Arabic + English)
   * Examples:
   *   "مراجعة العرض غداً 10:30 45د #العمل !1 @تركيز"
   *   "Finish quarterly report tomorrow 14:00-15:30 !p1 #Work @computer"
   */
  function parseSmartTaskInput(rawText, state, todayIso) {
    const today = todayIso || getLocalIsoDate();
    let text = String(rawText || '').trim();
    const result = {
      title: text,
      dueDate: '',
      startTime: '',
      endTime: '',
      durationMins: null,
      priority: null,
      quadrant: null,
      gtdContext: null,
      category: null,
      projectId: null,
      tags: []
    };
    if (!text) return result;

    // 1. Time range like 10:00-11:30 or 10:00->11:30
    const rangeMatch = /(?:^|\s)(\d{1,2}:\d{2})\s*(?:-|→|to|إلى)\s*(\d{1,2}:\d{2})(?=\s|$)/i.exec(text);
    if (rangeMatch) {
      const s = minsToTimeStr(timeStrToMins(rangeMatch[1]) ?? 540);
      const e = minsToTimeStr(timeStrToMins(rangeMatch[2]) ?? 585);
      result.startTime = s;
      result.endTime = e;
      result.durationMins = calcDurationMins(s, e);
      text = text.replace(rangeMatch[0], ' ');
    } else {
      // Single 24h time like 14:30 or 09:00
      const timeMatch = /(?:^|\s)(\d{1,2}:\d{2})(?=\s|$)/.exec(text);
      if (timeMatch && timeStrToMins(timeMatch[1]) !== null) {
        result.startTime = minsToTimeStr(timeStrToMins(timeMatch[1]));
        text = text.replace(timeMatch[0], ' ');
      } else {
        // 12h time like 4pm / 10am
        const ampmMatch = /(?:^|\s)(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?=\s|$)/i.exec(text);
        if (ampmMatch) {
          let h = Number(ampmMatch[1]) % 12;
          if (ampmMatch[3].toLowerCase() === 'pm') h += 12;
          const m = Number(ampmMatch[2] || 0);
          if (h >= 0 && h < 24 && m >= 0 && m < 60) {
            result.startTime = minsToTimeStr(h * 60 + m);
            text = text.replace(ampmMatch[0], ' ');
          }
        }
      }
    }

    // 2. Duration tokens: 45m, 30min, 45د, 45 دقيقة, 1.5h, 2س
    const durMinMatch = /(?:^|\s)(\d{1,3})\s*(?:m|min|mins|د|دقيقة|دقائق)(?=\s|$)/i.exec(text);
    if (durMinMatch) {
      result.durationMins = Math.min(480, Math.max(2, Number(durMinMatch[1])));
      text = text.replace(durMinMatch[0], ' ');
    } else {
      const durHrMatch = /(?:^|\s)(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|س|ساعة|ساعات)(?=\s|$)/i.exec(text);
      if (durHrMatch) {
        result.durationMins = Math.min(480, Math.max(5, Math.round(Number(durHrMatch[1]) * 60)));
        text = text.replace(durHrMatch[0], ' ');
      }
    }

    if (result.startTime && !result.endTime) {
      result.endTime = addMinutesToTimeStr(result.startTime, result.durationMins || 45);
    }

    // 3. Date tokens
    const isoMatch = /(?:^|\s)(\d{4}-\d{2}-\d{2})(?=\s|$)/.exec(text);
    if (isoMatch) {
      result.dueDate = isoMatch[1];
      text = text.replace(isoMatch[0], ' ');
    } else if (/(?:^|\s)(بعد غد|بعد بكره)(?=\s|$)/i.test(text)) {
      result.dueDate = addDaysIso(today, 2);
      text = text.replace(/(?:^|\s)(بعد غد|بعد بكره)(?=\s|$)/i, ' ');
    } else if (/(?:^|\s)(غداً|غدا|بكرة|بكره|tomorrow|tmr)(?=\s|$)/i.test(text)) {
      result.dueDate = addDaysIso(today, 1);
      text = text.replace(/(?:^|\s)(غداً|غدا|بكرة|بكره|tomorrow|tmr)(?=\s|$)/i, ' ');
    } else if (/(?:^|\s)(اليوم|today)(?=\s|$)/i.test(text)) {
      result.dueDate = today;
      text = text.replace(/(?:^|\s)(اليوم|today)(?=\s|$)/i, ' ');
    }

    // 4. Priority tokens (!1, !p1, !عاجل, !هام, etc.)
    const prioMap = [
      { re: /(?:^|\s)!(?:p?1|عاجل|حرج|urgent|critical)(?=\s|$)/i, p: 'p1', q: 'q1' },
      { re: /(?:^|\s)!(?:p?2|هام|high|important)(?=\s|$)/i, p: 'p2', q: 'q2' },
      { re: /(?:^|\s)!(?:p?3|متوسط|medium)(?=\s|$)/i, p: 'p3', q: 'q3' },
      { re: /(?:^|\s)!(?:p?4|منخفض|low)(?=\s|$)/i, p: 'p4', q: 'q4' }
    ];
    for (const pm of prioMap) {
      if (pm.re.test(text)) {
        result.priority = pm.p;
        result.quadrant = pm.q;
        text = text.replace(pm.re, ' ');
        break;
      }
    }

    // 5. GTD Context tokens (@computer, @حاسوب, etc.)
    const ctxAliases = {
      '@computer': '@computer', '@حاسوب': '@computer', '@كمبيوتر': '@computer',
      '@phone': '@phone', '@هاتف': '@phone', '@جوال': '@phone',
      '@deep-work': '@deep-work', '@تركيز_عميق': '@deep-work', '@تركيز': '@deep-work', '@عميق': '@deep-work',
      '@home': '@home', '@منزل': '@home', '@البيت': '@home',
      '@errands': '@errands', '@مشاوير': '@errands',
      '@low-energy': '@low-energy', '@طاقة_هادئة': '@low-energy'
    };
    const ctxMatch = /(?:^|\s)(@[^\s]+)/g;
    let cm;
    const toRemoveCtx = [];
    while ((cm = ctxMatch.exec(text)) !== null) {
      const token = cm[1].toLowerCase();
      if (ctxAliases[token]) {
        result.gtdContext = ctxAliases[token];
        toRemoveCtx.push(cm[0]);
      }
    }
    toRemoveCtx.forEach((r) => { text = text.replace(r, ' '); });

    // 6. Hashtags (#category, #project, or #tag)
    const cats = (state && Array.isArray(state.categories)) ? state.categories : [];
    const projs = (state && Array.isArray(state.projects)) ? state.projects : [];
    const tagRe = /(?:^|\s)#([^\s#]+)/g;
    let tm;
    const toRemoveTags = [];
    while ((tm = tagRe.exec(text)) !== null) {
      const tag = tm[1];
      const tagLow = tag.toLowerCase().replace(/_/g, ' ');
      const matchedCat = cats.find((c) =>
        c.id.toLowerCase() === tagLow ||
        (c.nameAr && c.nameAr.toLowerCase() === tagLow) ||
        (c.nameEn && c.nameEn.toLowerCase() === tagLow)
      );
      if (matchedCat) {
        result.category = matchedCat.id;
      } else {
        const matchedProj = projs.find((p) =>
          (p.nameAr && p.nameAr.toLowerCase().replace(/\s+/g, '') === tagLow.replace(/\s+/g, '')) ||
          (p.nameEn && p.nameEn.toLowerCase().replace(/\s+/g, '') === tagLow.replace(/\s+/g, '')) ||
          (p.name && p.name.toLowerCase().replace(/\s+/g, '') === tagLow.replace(/\s+/g, ''))
        );
        if (matchedProj) {
          result.projectId = matchedProj.id;
        } else {
          result.tags.push(tag);
        }
      }
      toRemoveTags.push(tm[0]);
    }
    toRemoveTags.forEach((r) => { text = text.replace(r, ' '); });

    const cleaned = text.replace(/\s+/g, ' ').trim();
    result.title = cleaned || String(rawText || '').trim();
    return result;
  }

  function createNextRecurringOccurrence(task, todayIso) {
    if (!task || !task.recurrence || task.recurrence === 'none') return null;
    const baseIso = task.dueDate || todayIso || getLocalIsoDate();
    if (task.recurrenceSpawnedFor) return null;

    let nextIso = baseIso;
    if (task.recurrence === 'daily') {
      nextIso = addDaysIso(baseIso, 1);
    } else if (task.recurrence === 'weekdays') {
      // Mon-Fri
      let cand = addDaysIso(baseIso, 1);
      for (let i = 0; i < 7; i++) {
        const d = parseIsoDateLocal(cand);
        const dow = d.getDay();
        if (dow !== 0 && dow !== 6) break;
        cand = addDaysIso(cand, 1);
      }
      nextIso = cand;
    } else if (task.recurrence === 'arab_workdays') {
      // Sun-Thu
      let cand = addDaysIso(baseIso, 1);
      for (let i = 0; i < 7; i++) {
        const d = parseIsoDateLocal(cand);
        const dow = d.getDay();
        if (dow !== 5 && dow !== 6) break;
        cand = addDaysIso(cand, 1);
      }
      nextIso = cand;
    } else if (task.recurrence === 'weekly') {
      nextIso = addDaysIso(baseIso, 7);
    } else if (task.recurrence === 'monthly') {
      const d = parseIsoDateLocal(baseIso) || new Date();
      d.setMonth(d.getMonth() + 1);
      nextIso = getLocalIsoDate(d);
    }

    const now = Date.now();
    return {
      ...task,
      id: uid('task'),
      dueDate: nextIso,
      completed: false,
      completedAt: null,
      kanbanStatus: 'todo',
      trackedSeconds: 0,
      recurrenceSpawnedFor: null,
      subtasks: Array.isArray(task.subtasks)
        ? task.subtasks.map((s) => ({ ...s, id: uid('st'), done: false }))
        : [],
      createdAt: now,
      updatedAt: now
    };
  }

  function analyzeDailySchedule(tasks, dateIso) {
    const today = getLocalIsoDate();
    const target = dateIso || today;
    const dayTasks = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => {
        if (t.dueDate === target) return true;
        if (!t.dueDate && target === today && !t.completed) return true;
        return false;
      })
      .map((t) => {
        const startM = timeStrToMins(t.startTime);
        const dur = Math.max(5, Number(t.durationMins) || calcDurationMins(t.startTime, t.endTime));
        const endM = startM !== null ? Math.min(1440, startM + dur) : null;
        return { task: t, startM, endM, dur };
      })
      .filter((x) => x.startM !== null)
      .sort((a, b) => a.startM - b.startM);

    const conflictIds = new Set();
    const freeGaps = [];
    let maxEndM = -1;
    let maxEndTask = null;
    for (let i = 0; i < dayTasks.length; i++) {
      const curr = dayTasks[i];
      if (i > 0) {
        if (curr.startM < maxEndM) {
          if (maxEndTask) conflictIds.add(maxEndTask.id);
          conflictIds.add(curr.task.id);
        } else if (curr.startM - maxEndM >= 25) {
          freeGaps.push({
            afterTaskId: maxEndTask ? maxEndTask.id : dayTasks[i - 1].task.id,
            startStr: minsToTimeStr(maxEndM),
            endStr: minsToTimeStr(curr.startM),
            gapMins: curr.startM - maxEndM
          });
        }
      }
      if (curr.endM > maxEndM) {
        maxEndM = curr.endM;
        maxEndTask = curr.task;
      }
    }

    const totalPlannedMins = dayTasks.reduce((s, x) => s + x.dur, 0);
    const totalTrackedSec = dayTasks.reduce((s, x) => s + (Number(x.task.trackedSeconds) || 0), 0);

    return {
      blocks: dayTasks,
      conflictIds,
      freeGaps,
      totalPlannedMins,
      totalTrackedSec
    };
  }

  function isTaskBlocked(task, allTasks) {
    if (!task || !Array.isArray(task.dependsOn) || task.dependsOn.length === 0) return false;
    const map = new Map((allTasks || []).map((t) => [t.id, t]));
    return task.dependsOn.some((depId) => {
      const dep = map.get(depId);
      return dep && !dep.completed;
    });
  }

  function pruneTombstones(list, nowMs) {
    const now = nowMs || Date.now();
    const map = new Map();
    (Array.isArray(list) ? list : []).forEach((item) => {
      if (!item || !item.id) return;
      const ts = Number(item.deletedAt) || 0;
      if (now - ts > TOMBSTONE_TTL_MS) return;
      const existing = map.get(item.id);
      if (!existing || ts > Number(existing.deletedAt || 0)) {
        map.set(item.id, { id: item.id, kind: item.kind || 'unknown', deletedAt: ts });
      }
    });
    return Array.from(map.values());
  }

  function computeCoreDataSignature(st) {
    if (!st || typeof st !== 'object') return '';
    try {
      const tasksArr = Array.isArray(st.tasks)
        ? st.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            titleAr: t.titleAr,
            titleEn: t.titleEn,
            completed: Boolean(t.completed),
            completedAt: t.completedAt || null,
            quadrant: t.quadrant || 'q1',
            priority: t.priority || 'p2',
            kanbanStatus: t.kanbanStatus || 'todo',
            category: t.category || 'Work',
            color: t.color || '#2563eb',
            projectId: t.projectId || null,
            goalId: t.goalId || null,
            gtdList: t.gtdList || 'next',
            gtdContext: t.gtdContext || '@computer',
            dueDate: t.dueDate || '',
            startTime: t.startTime || '',
            endTime: t.endTime || '',
            durationMins: Number(t.durationMins || 0),
            trackedSeconds: Number(t.trackedSeconds || 0),
            notes: t.notes || '',
            notesAr: t.notesAr || '',
            notesEn: t.notesEn || '',
            tags: Array.isArray(t.tags) ? t.tags : [],
            recurrence: t.recurrence || 'none',
            dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
            subtasks: Array.isArray(t.subtasks) ? t.subtasks : []
          }))
        : [];

      const projectsArr = Array.isArray(st.projects)
        ? st.projects.map((p) => ({
            id: p.id,
            name: p.name,
            nameAr: p.nameAr,
            nameEn: p.nameEn,
            description: p.description || '',
            descriptionAr: p.descriptionAr || '',
            descriptionEn: p.descriptionEn || '',
            color: p.color,
            icon: p.icon,
            status: p.status,
            startDate: p.startDate,
            targetDate: p.targetDate,
            goalId: p.goalId || null,
            milestones: Array.isArray(p.milestones) ? p.milestones : []
          }))
        : [];

      const goalsArr = Array.isArray(st.goals)
        ? st.goals.map((g) => ({
            id: g.id,
            title: g.title,
            titleAr: g.titleAr,
            titleEn: g.titleEn,
            description: g.description || '',
            descriptionAr: g.descriptionAr || '',
            descriptionEn: g.descriptionEn || '',
            area: g.area,
            horizon: g.horizon,
            targetDate: g.targetDate,
            status: g.status,
            color: g.color,
            icon: g.icon,
            keyResults: Array.isArray(g.keyResults) ? g.keyResults : [],
            checkIns: Array.isArray(g.checkIns) ? g.checkIns : []
          }))
        : [];

      const habitsArr = Array.isArray(st.habits)
        ? st.habits.map((h) => ({
            id: h.id,
            type: h.type,
            title: h.title,
            titleEn: h.titleEn,
            anchor: h.anchor,
            anchorEn: h.anchorEn,
            identity: h.identity,
            identityEn: h.identityEn,
            law1Obvious: h.law1Obvious,
            law1ObviousEn: h.law1ObviousEn,
            law2Attractive: h.law2Attractive,
            law2AttractiveEn: h.law2AttractiveEn,
            law3Easy: h.law3Easy,
            law3EasyEn: h.law3EasyEn,
            law4Satisfying: h.law4Satisfying,
            law4SatisfyingEn: h.law4SatisfyingEn,
            replacement: h.replacement,
            replacementEn: h.replacementEn,
            law1Invisible: h.law1Invisible,
            law1InvisibleEn: h.law1InvisibleEn,
            law3Difficult: h.law3Difficult,
            law3DifficultEn: h.law3DifficultEn,
            law4Unsatisfying: h.law4Unsatisfying,
            law4UnsatisfyingEn: h.law4UnsatisfyingEn,
            targetPerWeek: Number(h.targetPerWeek || 7),
            streak: Number(h.streak || 0),
            bestStreak: Number(h.bestStreak || 0),
            urgesResisted: Number(h.urgesResisted || 0),
            historyByDate: h.historyByDate || {}
          }))
        : [];

      const prefs = {
        lang: st.lang || 'ar',
        theme: st.theme || 'dark',
        textAlignMode: st.textAlignMode || 'auto',
        zenMode: Boolean(st.zenMode),
        ambientPreset: st.ambientPreset || 'rain',
        upcomingAlertEnabled: Boolean(st.upcomingAlertEnabled),
        soundAlertsEnabled: Boolean(st.soundAlertsEnabled),
        pomodoroSettings: st.pomodoroSettings || null
      };

      return JSON.stringify({
        tasks: tasksArr,
        projects: projectsArr,
        goals: goalsArr,
        habits: habitsArr,
        categories: Array.isArray(st.categories) ? st.categories : [],
        focusSessions: Array.isArray(st.focusSessions) ? st.focusSessions : [],
        weeklyReview: st.weeklyReview || {},
        dailyReflections: st.dailyReflections || {},
        deletedItems: Array.isArray(st.deletedItems) ? st.deletedItems : [],
        prefs
      });
    } catch (e) {
      return '';
    }
  }

  function mergeByIdWithTombstones(cloudArr, localArr, tombstoneMap, mergeConflictFn) {
    const map = new Map();
    const addOrMerge = (item, isLocal) => {
      if (!item || !item.id) return;
      const tombTs = tombstoneMap.get(item.id);
      const itemTs = Number(item.updatedAt || item.createdAt || 0);
      if (tombTs && tombTs >= itemTs) {
        return; // Item was deleted more recently than its last edit
      }
      const existing = map.get(item.id);
      if (!existing) {
        map.set(item.id, item);
      } else {
        map.set(item.id, mergeConflictFn(existing, item, isLocal));
      }
    };
    (Array.isArray(cloudArr) ? cloudArr : []).forEach((x) => addOrMerge(x, false));
    (Array.isArray(localArr) ? localArr : []).forEach((x) => addOrMerge(x, true));
    return Array.from(map.values());
  }

  function mergeWorkspaces(cloudData, localState) {
    if (!cloudData || typeof cloudData !== 'object') return localState;
    if (!localState || typeof localState !== 'object') return cloudData;

    const now = Date.now();
    const mergedTombstones = pruneTombstones(
      [].concat(cloudData.deletedItems || [], localState.deletedItems || []),
      now
    );
    const tombMap = new Map(mergedTombstones.map((d) => [d.id, Number(d.deletedAt || 0)]));

    const cloudLastSaved = Number(cloudData.lastSaved || 0);
    const localLastSaved = Number(localState.lastSaved || 0);
    const basePrefsFromLocal = localLastSaved >= cloudLastSaved;

    const mergedTasks = mergeByIdWithTombstones(cloudData.tasks, localState.tasks, tombMap, (cloudT, localT) => {
      const cUpd = Number(cloudT.updatedAt || cloudT.createdAt || 0);
      const lUpd = Number(localT.updatedAt || localT.createdAt || 0);
      const winner = lUpd >= cUpd ? localT : cloudT;
      return Object.assign({}, winner, {
        trackedSeconds: Math.max(Number(cloudT.trackedSeconds || 0), Number(localT.trackedSeconds || 0)),
        updatedAt: Math.max(cUpd, lUpd)
      });
    });

    const mergedProjects = mergeByIdWithTombstones(cloudData.projects, localState.projects, tombMap, (cP, lP) => {
      const cUpd = Number(cP.updatedAt || cP.createdAt || 0);
      const lUpd = Number(lP.updatedAt || lP.createdAt || 0);
      return lUpd >= cUpd ? lP : cP;
    });

    const mergedGoals = mergeByIdWithTombstones(cloudData.goals, localState.goals, tombMap, (cG, lG) => {
      const cUpd = Number(cG.updatedAt || cG.createdAt || 0);
      const lUpd = Number(lG.updatedAt || lG.createdAt || 0);
      return lUpd >= cUpd ? lG : cG;
    });

    const today = getLocalIsoDate();
    const mergedHabits = mergeByIdWithTombstones(cloudData.habits, localState.habits, tombMap, (cH, lH) => {
      const cUpd = Number(cH.updatedAt || 0);
      const lUpd = Number(lH.updatedAt || 0);
      const winner = lUpd >= cUpd ? lH : cH;
      const mergedHist = Object.assign({}, cH.historyByDate || {}, lH.historyByDate || {});
      return Object.assign({}, winner, {
        historyByDate: mergedHist,
        streak: computeHabitStreak(mergedHist, today),
        bestStreak: Math.max(Number(cH.bestStreak || 0), Number(lH.bestStreak || 0), computeHabitStreak(mergedHist, today)),
        urgesResisted: Math.max(Number(cH.urgesResisted || 0), Number(lH.urgesResisted || 0)),
        updatedAt: Math.max(cUpd, lUpd)
      });
    });

    const mergedCategories = mergeByIdWithTombstones(cloudData.categories, localState.categories, tombMap, (cC, lC) => {
      return basePrefsFromLocal ? lC : cC;
    });

    // Union focusSessions by id
    const sessionMap = new Map();
    [].concat(cloudData.focusSessions || [], localState.focusSessions || []).forEach((s) => {
      if (s && s.id && !sessionMap.has(s.id)) sessionMap.set(s.id, s);
    });
    const mergedFocusSessions = Array.from(sessionMap.values())
      .sort((a, b) => Number(b.endedAt || 0) - Number(a.endedAt || 0))
      .slice(0, 500);

    // Merge dailyReflections by date, preferring the newer completedAt per date
    const mergedReflections = Object.assign({}, cloudData.dailyReflections || {});
    const localRefs = localState.dailyReflections || {};
    Object.keys(localRefs).forEach((dateKey) => {
      const cRef = mergedReflections[dateKey];
      const lRef = localRefs[dateKey];
      if (!cRef || Number((lRef && lRef.completedAt) || 0) >= Number((cRef && cRef.completedAt) || 0)) {
        mergedReflections[dateKey] = lRef;
      }
    });

    const cloudRevTs = Number((cloudData.weeklyReview && cloudData.weeklyReview.lastCompletedAt) || 0);
    const localRevTs = Number((localState.weeklyReview && localState.weeklyReview.lastCompletedAt) || 0);
    const mergedWeeklyReview = localRevTs >= cloudRevTs
      ? (localState.weeklyReview || cloudData.weeklyReview || { steps: [false, false, false, false], lastCompletedAt: null })
      : (cloudData.weeklyReview || { steps: [false, false, false, false], lastCompletedAt: null });

    const base = basePrefsFromLocal
      ? Object.assign({}, cloudData, localState)
      : Object.assign({}, localState, cloudData);

    return Object.assign({}, base, {
      id: 'primary_workspace',
      schemaVersion: SCHEMA_VERSION,
      isTimerRunning: false,
      pendingOfflineCloudSync: false,
      tasks: mergedTasks,
      projects: mergedProjects,
      goals: mergedGoals,
      habits: mergedHabits,
      categories: mergedCategories,
      focusSessions: mergedFocusSessions,
      dailyReflections: mergedReflections,
      weeklyReview: mergedWeeklyReview,
      deletedItems: mergedTombstones,
      lastSaved: Math.max(cloudLastSaved, localLastSaved, now)
    });
  }

  return {
    SCHEMA_VERSION,
    uid,
    getLocalIsoDate,
    parseIsoDateLocal,
    addDaysIso,
    getWeekDatesIso,
    timeStrToMins,
    minsToTimeStr,
    calcDurationMins,
    addMinutesToTimeStr,
    formatMMSS,
    formatHMS,
    escapeHtml,
    buildDefaultData,
    normalizeTask,
    normalizeHabit,
    normalizeProject,
    normalizeGoal,
    computeHabitStreak,
    computeProjectStats,
    computeKeyResultProgress,
    computeGoalProgress,
    parseSmartTaskInput,
    createNextRecurringOccurrence,
    analyzeDailySchedule,
    isTaskBlocked,
    pruneTombstones,
    computeCoreDataSignature,
    mergeWorkspaces
  };
}));
