'use strict';

(() => {
  const STEP_DEFS = [
    { key: 'carType', defaultLabel: 'Тип авто' },
    { key: 'radius', defaultLabel: 'Радіус' },
    { key: 'diskType', defaultLabel: 'Диски / шини' },
    { key: 'service', defaultLabel: 'Послуга' },
    { key: 'wheels', defaultLabel: 'Кількість' },
    { key: 'summary', defaultLabel: 'Запис' }
  ];

  let CFG = null;
  let toastTimer = null;
  let slotsReqId = 0;
  const tg = (typeof window !== 'undefined' && window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
  const inTelegram = Boolean(tg && ((tg.platform && tg.platform !== 'unknown') || tg.initData));

  function haptic(type = 'select') {
    try {
      if (!tg || !tg.HapticFeedback) return;
      if (type === 'select') tg.HapticFeedback.selectionChanged();
      else tg.HapticFeedback.notificationOccurred(type);
    } catch (_) {}
  }

  function applyTelegramTheme() {
    if (!tg || !tg.themeParams) return;
    const tp = tg.themeParams;
    const root = document.documentElement.style;
    if (tp.bg_color) root.setProperty('--tg-theme-bg-color', tp.bg_color);
    if (tp.secondary_bg_color) root.setProperty('--tg-theme-secondary-bg-color', tp.secondary_bg_color);
    if (tp.section_bg_color) root.setProperty('--tg-theme-section-bg-color', tp.section_bg_color);
    if (tp.text_color) root.setProperty('--tg-theme-text-color', tp.text_color);
    if (tp.hint_color) root.setProperty('--tg-theme-hint-color', tp.hint_color);
    if (tp.button_color) root.setProperty('--tg-theme-button-color', tp.button_color);
    if (tp.button_text_color) root.setProperty('--tg-theme-button-text-color', tp.button_text_color);
  }

  function syncTelegramChrome() {
    if (!inTelegram) return;
    try {
      if (state.activeStep > 0) tg.BackButton.show();
      else tg.BackButton.hide();

      if (state.activeStep === 5 && !state.bookedResult) {
        const est = calculateEstimate();
        const label = state.submitting
          ? 'Зберігаємо запис...'
          : (CFG?.showPrices && est.total > 0
            ? `Підтвердити запис (${est.isFrom ? 'від ' : '~'}${fmtMoney(est.total)})`
            : 'Підтвердити запис');
        tg.MainButton.setText(label);
        tg.MainButton.show();
        if (!state.submitting && validateBooking() === '') tg.MainButton.enable();
        else tg.MainButton.disable();
      } else {
        tg.MainButton.hide();
      }
    } catch (_) {}
  }

  function initTelegramWebApp() {
    if (!tg) return;
    try {
      tg.ready();
      tg.expand();
      applyTelegramTheme();
      if (typeof tg.onEvent === 'function') {
        tg.onEvent('themeChanged', applyTelegramTheme);
      }
      const user = tg.initDataUnsafe && tg.initDataUnsafe.user;
      if (user && !state.clientName) {
        state.clientName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
      }
      if (inTelegram) {
        tg.MainButton.onClick(() => submitBooking());
        tg.BackButton.onClick(() => {
          if (state.activeStep > 0) {
            haptic('select');
            resetFromStep(state.activeStep - 1);
            renderAll();
          }
        });
      }
    } catch (_) {}
  }

  const state = {
    activeStep: 0,
    carType: null,
    radius: null,
    diskType: null,
    service: null,
    wheelCount: null,
    extras: new Set(),
    date: '',
    time: '',
    slots: [],
    slotsLoading: false,
    slotsReason: '',
    clientName: '',
    phone: '',
    carPlate: '',
    comment: '',
    submitting: false,
    bookedResult: null
  };

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtMoney(n) {
    return `${Math.round(Number(n) || 0).toLocaleString('uk-UA')} ${CFG?.currency || 'грн'}`;
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function localYMD(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function timeToMin(t) {
    const [h, m] = String(t || '00:00').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }

  function minToTime(mins) {
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  }

  function getPriceCategory() {
    return state.carType ? state.carType.priceCategory : 'passenger';
  }

  function getRadiusPriceEntry(cat, rad) {
    if (!CFG || !rad) return null;
    const catTable = CFG.prices[cat] || {};
    if (catTable[rad]) return catTable[rad];
    // Graceful fallback if radius (e.g. R18) is outside van/suv table
    if (cat === 'van' && CFG.prices.suv[rad]) return CFG.prices.suv[rad];
    return CFG.prices.passenger[rad] || null;
  }

  function getRollingPrice(rad, diskType, cat) {
    const row = CFG?.prices?.rolling?.[rad];
    if (!row) return null;
    if (cat === 'van' && diskType?.id === 'steel' && row.van != null) return Number(row.van);
    const key = diskType?.rollingKey || 'alloy';
    return row[key] != null ? Number(row[key]) : null;
  }

  function getServicePrice(srv, wheels) {
    if (!srv || !CFG) return { sum: null, isFrom: false };
    const cat = getPriceCategory();
    const rad = state.radius;
    const w = Math.max(1, Number(wheels) || srv.defaultWheels || 4);
    const entry = getRadiusPriceEntry(cat, rad);

    if (srv.mode === 'full') {
      if (!entry) return { sum: null, isFrom: false };
      if (w === 4 && entry.w4 != null) return { sum: entry.w4, isFrom: false };
      if (w === 2 && entry.w2 != null) return { sum: entry.w2, isFrom: false };
      if (entry.pos != null) return { sum: entry.pos * 3 * w, isFrom: false };
      return { sum: null, isFrom: false };
    }
    if (srv.mode === 'pos') {
      return entry && entry.pos != null ? { sum: entry.pos * w, isFrom: false } : { sum: null, isFrom: false };
    }
    if (srv.mode === 'rolling') {
      const rp = getRollingPrice(rad, state.diskType, cat);
      return rp != null ? { sum: rp * w, isFrom: state.diskType?.rollingKey === 'alloy' } : { sum: null, isFrom: false };
    }
    if (srv.mode === 'fixed_per_wheel') {
      return { sum: (Number(srv.fixedPrice) || 0) * w, isFrom: srv.id === 'patch' };
    }
    if (srv.mode === 'fixed_flat') {
      return { sum: Number(srv.fixedPrice) || 0, isFrom: false };
    }
    return { sum: null, isFrom: false };
  }

  function getExtraPrice(ex, wheels) {
    const w = Math.max(1, Number(wheels) || 4);
    if (ex.priceType === 'per_wheel') return (Number(ex.price) || 0) * w;
    if (ex.priceType === 'pos') {
      const entry = getRadiusPriceEntry(getPriceCategory(), state.radius);
      return entry && entry.pos != null ? entry.pos * w : null;
    }
    return Number(ex.price) || 0;
  }

  function calculateEstimate() {
    if (!state.service) return { total: 0, isFrom: false, hasUnknown: false };
    const w = state.wheelCount || state.service.defaultWheels || 4;
    const base = getServicePrice(state.service, w);
    let total = base.sum != null ? base.sum : 0;
    let isFrom = base.isFrom;
    let hasUnknown = base.sum == null;

    for (const exId of state.extras) {
      const ex = (CFG.extras || []).find(x => x.id === exId);
      if (!ex) continue;
      const ep = getExtraPrice(ex, w);
      if (ep == null) hasUnknown = true;
      else total += ep;
    }
    return { total, isFrom, hasUnknown };
  }

  function generateFallbackSlots(date, duration) {
    const sch = CFG.defaultSchedule || { workStart: '08:00', workEnd: '19:00', breakStart: '13:00', breakEnd: '14:00', daysOff: [0] };
    const [y, m, d] = date.split('-').map(Number);
    const dow = new Date(y, m - 1, d).getDay();
    if ((sch.daysOff || []).includes(dow)) {
      return { slots: [], reason: 'Неділя — вихідний день. Оберіть іншу дату.' };
    }
    const now = new Date();
    const today = localYMD(0);
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const wStart = timeToMin(sch.workStart);
    const wEnd = timeToMin(sch.workEnd);
    const bStart = sch.breakStart ? timeToMin(sch.breakStart) : -1;
    const bEnd = sch.breakEnd ? timeToMin(sch.breakEnd) : -1;
    const minStart = date === today ? nowMin + 15 : wStart;
    const out = [];
    for (let t = wStart; t + duration <= wEnd; t += 30) {
      if (t < minStart) continue;
      if (bEnd > bStart && t < bEnd && t + duration > bStart) continue;
      out.push(minToTime(t));
    }
    return { slots: out, reason: out.length ? '' : 'На обрану дату вільних слотів уже немає.' };
  }

  async function loadSlotsForDate(date) {
    const reqId = ++slotsReqId;
    const dur = state.service?.duration || 60;
    state.slotsLoading = true;
    state.slotsReason = '';
    state.slots = [];
    state.time = '';
    renderStepPanel();

    let loaded = false;
    let nextSlots = [];
    let nextReason = '';
    if (CFG.slotsApiUrl) {
      try {
        const res = await fetch(`${CFG.slotsApiUrl}?action=slots&date=${encodeURIComponent(date)}&duration=${dur}`);
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.free_slots)) {
            nextSlots = data.free_slots;
            nextReason = data.reason || (data.free_slots.length ? '' : 'На цю дату вільних слотів немає.');
            loaded = true;
          }
        }
      } catch (_) {}
    }
    if (reqId !== slotsReqId) return; // Discard stale response if user switched dates
    if (loaded) {
      state.slots = nextSlots;
      state.slotsReason = nextReason;
    } else {
      const fb = generateFallbackSlots(date, dur);
      state.slots = fb.slots;
      state.slotsReason = fb.reason;
    }
    state.slotsLoading = false;
    renderStepPanel();
  }

  // Cascading reset: jumping to stepIdx clears all selections for steps >= stepIdx
  function resetFromStep(stepIdx) {
    if (stepIdx <= 0) state.carType = null;
    if (stepIdx <= 1) state.radius = null;
    if (stepIdx <= 2) state.diskType = null;
    if (stepIdx <= 3) state.service = null;
    if (stepIdx <= 4) {
      state.wheelCount = null;
      state.extras.clear();
    }
    if (stepIdx <= 5) {
      state.time = '';
      state.bookedResult = null;
      state.submitting = false;
    }
    state.activeStep = stepIdx;
  }

  function isStepCompleted(idx) {
    if (idx === 0) return Boolean(state.carType);
    if (idx === 1) return Boolean(state.radius);
    if (idx === 2) return Boolean(state.diskType);
    if (idx === 3) return Boolean(state.service);
    if (idx === 4) return Boolean(state.wheelCount) && state.activeStep > 4;
    return false;
  }

  function getStepTabLabel(idx) {
    if (idx === 0 && state.carType) return state.carType.short;
    if (idx === 1 && state.radius) return state.radius;
    if (idx === 2 && state.diskType) return state.diskType.short;
    if (idx === 3 && state.service) return state.service.short;
    if (idx === 4 && state.wheelCount) return `${state.wheelCount} кол.`;
    return STEP_DEFS[idx].defaultLabel;
  }

  function renderStepsBar() {
    const bar = document.getElementById('stepsBar');
    bar.innerHTML = STEP_DEFS.map((s, idx) => {
      const isActive = idx === state.activeStep;
      const completed = !isActive && isStepCompleted(idx);
      const disabled = !isActive && !completed;
      const cls = isActive ? 'active' : (completed ? 'completed' : 'disabled');
      const arrow = isActive ? '▲' : '▼';
      return `
        <button type="button" class="step-tab ${cls}" data-step="${idx}" ${disabled ? 'disabled aria-disabled="true"' : ''}>
          <span>${esc(getStepTabLabel(idx))}</span>
          <span class="step-arrow">${arrow}</span>
        </button>`;
    }).join('');

    const activeBtn = bar.querySelector('.step-tab.active');
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }

  function renderEstimateBar() {
    const bar = document.getElementById('estimateBar');
    const valEl = document.getElementById('estimateValue');
    const noteEl = document.getElementById('estimateNote');
    if (!CFG?.showPrices || !state.service || state.activeStep === 5) {
      bar.style.display = 'none';
      return;
    }
    const est = calculateEstimate();
    bar.style.display = 'flex';
    valEl.textContent = est.total > 0 ? `${est.isFrom ? 'від ' : '~'}${fmtMoney(est.total)}` : 'Уточнюється';
    noteEl.textContent = est.hasUnknown ? 'Частина послуг уточнюється на місці' : '';
  }

  function buildBookingPayload() {
    const est = calculateEstimate();
    const w = state.wheelCount || state.service?.defaultWheels || 4;
    const selectedExtras = Array.from(state.extras)
      .map(id => CFG.extras.find(x => x.id === id))
      .filter(Boolean)
      .map(ex => ({ id: ex.id, label: ex.label, price: getExtraPrice(ex, w) }));

    return {
      source: 'telegram_miniapp',
      tgUserId: (tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id) || null,
      carType: state.carType ? { id: state.carType.id, label: state.carType.label, category: state.carType.priceCategory } : null,
      radius: state.radius,
      diskType: state.diskType ? { id: state.diskType.id, label: state.diskType.label, rollingKey: state.diskType.rollingKey } : null,
      service: state.service ? { id: state.service.id, label: state.service.label, duration: state.service.duration, preset: state.service.preset } : null,
      wheelCount: w,
      extras: selectedExtras,
      date: state.date,
      time: state.time,
      clientName: state.clientName.trim(),
      phone: state.phone.trim(),
      carPlate: state.carPlate.trim().toUpperCase(),
      comment: state.comment.trim(),
      estimatedTotal: est.total,
      isFromPrice: est.isFrom,
      currency: CFG.currency || 'грн'
    };
  }

  function validateBooking() {
    if (!state.date || !state.time) return 'Оберіть дату та вільний час.';
    if (state.clientName.trim().length < 2) return "Введіть ваше ім'я.";
    if (state.phone.replace(/\D/g, '').length < 9) return 'Введіть коректний номер телефону (мінімум 9 цифр).';
    return '';
  }

  async function submitBooking() {
    if (state.submitting) return;
    const err = validateBooking();
    if (err) {
      haptic('error');
      showToast(err);
      return;
    }
    const payload = buildBookingPayload();

    if (CFG.slotsApiUrl) {
      state.submitting = true;
      renderStepPanel();
      try {
        const res = await fetch(`${CFG.slotsApiUrl}?action=book`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        state.submitting = false;
        if (res.ok && data && data.ok) {
          haptic('success');
          state.bookedResult = { ...data, payload };
          renderAll();
          return;
        }
        haptic('error');
        showToast(data.error || 'Не вдалося створити запис. Спробуйте ще раз.');
        if (Array.isArray(data.free_slots)) {
          state.slots = data.free_slots;
          state.time = '';
        }
        renderStepPanel();
        return;
      } catch (_) {
        state.submitting = false;
      }
    }

    if (inTelegram && typeof tg.sendData === 'function') {
      haptic('success');
      tg.sendData(JSON.stringify(payload));
    } else {
      showToast('Немає зв\'язку із сервером. Перевірте інтернет і спробуйте ще раз.');
      renderStepPanel();
    }
  }

  function renderStepPanel() {
    const panel = document.getElementById('stepPanel');
    const step = state.activeStep;

    if (step === 0) {
      panel.innerHTML = `
        <div class="panel-head">
          <div class="panel-title">1. Оберіть тип автомобіля</div>
          <div class="panel-hint">Від типу авто залежить тариф шиномонтажу</div>
        </div>
        <div class="tiles-grid">
          ${CFG.carTypes.map(c => `
            <button type="button" class="tile${state.carType?.id === c.id ? ' selected' : ''}" data-pick-car="${esc(c.id)}">
              <span class="tile-main">${esc(c.label)}</span>
            </button>`).join('')}
        </div>`;
    } else if (step === 1) {
      const cat = getPriceCategory();
      const radiiList = Array.isArray(state.carType?.radii) ? state.carType.radii : CFG.radii;
      panel.innerHTML = `
        <div class="panel-head">
          <div class="panel-title">2. Оберіть радіус коліс</div>
          <div class="panel-hint">${CFG.showPrices ? 'Під кожним радіусом вказана базова ціна перевзувки 4 коліс' : 'Оберіть діаметр коліс вашого автомобіля'}</div>
        </div>
        <div class="tiles-grid radii">
          ${radiiList.map(r => {
            const entry = CFG.showPrices ? getRadiusPriceEntry(cat, r) : null;
            const pTxt = entry?.w4 ? `${entry.w4} ${CFG.currency}` : '';
            return `
              <button type="button" class="tile${state.radius === r ? ' selected' : ''}" data-pick-rad="${esc(r)}">
                <span class="tile-main">${esc(r)}</span>
                ${pTxt ? `<span class="tile-sub price">${esc(pTxt)}</span>` : ''}
              </button>`;
          }).join('')}
        </div>`;
    } else if (step === 2) {
      panel.innerHTML = `
        <div class="panel-head">
          <div class="panel-title">3. Тип дисків / шин</div>
          <div class="panel-hint">Враховується при рихтуванні диска та складності монтажу</div>
        </div>
        <div class="tiles-grid">
          ${CFG.diskTypes.map(d => `
            <button type="button" class="tile${state.diskType?.id === d.id ? ' selected' : ''}" data-pick-disk="${esc(d.id)}">
              <span class="tile-main">${esc(d.label)}</span>
              ${d.note ? `<span class="tile-sub">${esc(d.note)}</span>` : ''}
            </button>`).join('')}
        </div>`;
    } else if (step === 3) {
      panel.innerHTML = `
        <div class="panel-head">
          <div class="panel-title">4. Оберіть послугу</div>
          <div class="panel-hint">${CFG.showPrices ? 'Ціни розраховані' : 'Оберіть потрібну послугу'} для ${esc(state.carType?.short || '')} ${esc(state.radius || '')}</div>
        </div>
        <div class="tiles-grid">
          ${CFG.services.map(s => {
            let pTxt = '';
            if (CFG.showPrices) {
              const p = getServicePrice(s, s.defaultWheels);
              pTxt = p.sum != null
                ? `${p.isFrom ? 'від ' : ''}${fmtMoney(p.sum)}${s.unit ? ` / ${s.unit}` : ` (${s.defaultWheels} кол.)`}`
                : 'уточнюється';
            }
            return `
              <button type="button" class="tile${state.service?.id === s.id ? ' selected' : ''}" data-pick-srv="${esc(s.id)}">
                <span class="tile-main">${esc(s.label)}</span>
                ${pTxt ? `<span class="tile-sub price">${esc(pTxt)}</span>` : ''}
              </button>`;
          }).join('')}
        </div>`;
    } else if (step === 4) {
      const curW = state.wheelCount || state.service?.defaultWheels || 4;
      state.wheelCount = curW;
      panel.innerHTML = `
        <div class="panel-head">
          <div class="panel-title">5. Кількість коліс та додаткові роботи</div>
          <div class="panel-hint">Оберіть кількість коліс і за потреби відмітьте додаткові опції</div>
        </div>
        <div class="tiles-grid cols-3">
          ${CFG.wheelCounts.map(wc => {
            const p = CFG.showPrices ? getServicePrice(state.service, wc.value) : { sum: null };
            const pTxt = p.sum != null ? `${p.isFrom ? 'від ' : ''}${fmtMoney(p.sum)}` : '';
            return `
              <button type="button" class="tile${curW === wc.value ? ' selected' : ''}" data-pick-wheels="${wc.value}">
                <span class="tile-main">${esc(wc.label)}</span>
                ${pTxt ? `<span class="tile-sub price">${esc(pTxt)}</span>` : ''}
              </button>`;
          }).join('')}
        </div>
        <div class="extras-box">
          <div class="extras-title">Додаткові роботи (необов'язково)</div>
          ${CFG.extras.map(ex => {
            const checked = state.extras.has(ex.id);
            const ep = CFG.showPrices ? getExtraPrice(ex, curW) : null;
            const pTxt = CFG.showPrices ? (ep != null ? `+${fmtMoney(ep)}` : 'за прайсом') : '';
            return `
              <label class="extra-row${checked ? ' checked' : ''}" data-extra-id="${esc(ex.id)}">
                <span class="extra-left">
                  <input type="checkbox" ${checked ? 'checked' : ''} data-extra-cb="${esc(ex.id)}">
                  <span>${esc(ex.label)}</span>
                </span>
                ${pTxt ? `<span class="extra-price">${esc(pTxt)}</span>` : ''}
              </label>`;
          }).join('')}
        </div>
        <button type="button" class="btn-primary" id="btnToSummary">Далі — обрати дату і час →</button>`;
    } else if (step === 5) {
      if (state.bookedResult) {
        const br = state.bookedResult;
        const p = br.payload || {};
        const sumVal = Number(p.estimatedTotal) || Number(br.estimated_total) || 0;
        const sumTxt = sumVal > 0 ? `${p.isFromPrice ? 'від ' : '~'}${fmtMoney(sumVal)}` : 'Уточнюється на місці';
        panel.innerHTML = `
          <div class="panel-head">
            <div class="panel-title">✅ Запис підтверджено!</div>
            <div class="panel-hint">Номер заявки: <strong>${esc(br.number || '')}</strong></div>
          </div>
          <div class="summary-card">
            <div class="summary-row"><span>Дата і час:</span><strong>${esc(br.date)} о ${esc(br.time)} (${esc(br.duration)} хв)</strong></div>
            <div class="summary-row"><span>Авто:</span><strong>${esc(p.carType?.label || '')} · ${esc(p.radius || '')}${p.carPlate ? ` (${esc(p.carPlate)})` : ''}</strong></div>
            <div class="summary-row"><span>Послуга:</span><strong>${esc(p.service?.label || '')} (${esc(p.wheelCount || 4)} кол.)</strong></div>
            <div class="summary-row"><span>Клієнт:</span><strong>${esc(p.clientName || '')} · ${esc(p.phone || '')}</strong></div>
            ${CFG.showPrices ? `<div class="summary-row summary-total"><span>Орієнтовна сума:</span><strong>${esc(sumTxt)}</strong></div>` : ''}
            <div class="summary-note">ℹ️ Остаточну ціну оголошує майстер після огляду авто.</div>
          </div>
          ${inTelegram ? '<button type="button" class="btn-primary" id="btnCloseMiniApp">Закрити</button>' : ''}
          <button type="button" class="btn-primary" id="btnNewBooking" style="margin-top:8px;background:var(--bg-sec);color:var(--text);border:1px solid var(--border-strong)">Створити ще один запис</button>`;

        const closeBtn = document.getElementById('btnCloseMiniApp');
        if (closeBtn) closeBtn.addEventListener('click', () => { try { tg.close(); } catch (_) {} });
        const newBtn = document.getElementById('btnNewBooking');
        if (newBtn) newBtn.addEventListener('click', () => { resetFromStep(0); renderAll(); });
        renderEstimateBar();
        syncTelegramChrome();
        return;
      }

      const est = calculateEstimate();
      const d0 = localYMD(0);
      const d1 = localYMD(1);
      const d2 = localYMD(2);
      const extrasText = Array.from(state.extras)
        .map(id => CFG.extras.find(x => x.id === id)?.label)
        .filter(Boolean)
        .join(', ');

      let slotsHtml = '';
      if (state.slotsLoading) {
        slotsHtml = '<div class="loading">Перевіряємо вільний час...</div>';
      } else if (state.slots.length) {
        slotsHtml = `<div class="slots-grid">${state.slots.map(t => `
          <button type="button" class="slot-btn${state.time === t ? ' selected' : ''}" data-pick-time="${esc(t)}">${esc(t)}</button>
        `).join('')}</div>`;
      } else {
        slotsHtml = `<div class="slots-empty">${esc(state.slotsReason || 'На цю дату вільних слотів немає.')}</div>`;
      }

      panel.innerHTML = `
        <div class="panel-head">
          <div class="panel-title">6. Підсумок та запис</div>
          <div class="panel-hint">Перевірте дані, оберіть зручний час і підтвердьте запис</div>
        </div>

        <div class="summary-card">
          <div class="summary-row"><span>Авто:</span><strong>${esc(state.carType?.label)} · ${esc(state.radius)}</strong></div>
          <div class="summary-row"><span>Диски / шини:</span><strong>${esc(state.diskType?.label)}</strong></div>
          <div class="summary-row"><span>Послуга:</span><strong>${esc(state.service?.label)} (${state.wheelCount} кол.)</strong></div>
          ${extrasText ? `<div class="summary-row"><span>Додатково:</span><strong>${esc(extrasText)}</strong></div>` : ''}
          ${CFG.showPrices ? `<div class="summary-row summary-total">
            <span>Орієнтовна сума:</span>
            <strong>${est.total > 0 ? `${est.isFrom ? 'від ' : '~'}${fmtMoney(est.total)}` : 'Уточнюється на місці'}</strong>
          </div>` : ''}
          <div class="summary-note">ℹ️ Остаточну ціну оголошує майстер після огляду авто.</div>
        </div>

        <div class="form-group">
          <label class="form-label">Дата візиту <span class="req">*</span></label>
          <div class="date-chips">
            <button type="button" class="chip${state.date === d0 ? ' active' : ''}" data-pick-date="${d0}">Сьогодні</button>
            <button type="button" class="chip${state.date === d1 ? ' active' : ''}" data-pick-date="${d1}">Завтра</button>
            <button type="button" class="chip${state.date === d2 ? ' active' : ''}" data-pick-date="${d2}">Післязавтра</button>
          </div>
          <input type="date" id="maDate" min="${d0}" value="${esc(state.date)}">
        </div>

        <div class="form-group">
          <label class="form-label">Вільний час (${state.service?.duration || 60} хв) <span class="req">*</span></label>
          ${slotsHtml}
        </div>

        <div class="form-grid">
          <div class="form-group">
            <label class="form-label" for="maName">Ваше ім'я <span class="req">*</span></label>
            <input type="text" id="maName" value="${esc(state.clientName)}" placeholder="Напр. Олександр">
          </div>
          <div class="form-group">
            <label class="form-label" for="maPhone">Телефон <span class="req">*</span></label>
            <input type="tel" id="maPhone" value="${esc(state.phone)}" placeholder="099 123 45 67">
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" for="maPlate">Номер авто (необов'язково)</label>
          <input type="text" id="maPlate" value="${esc(state.carPlate)}" placeholder="AA 1234 BB" style="text-transform:uppercase">
        </div>

        <div class="form-group">
          <label class="form-label" for="maComment">Коментар (необов'язково)</label>
          <textarea id="maComment" placeholder="Марка авто або побажання">${esc(state.comment)}</textarea>
        </div>

        <button type="button" class="btn-primary" id="btnConfirmBooking" ${state.submitting ? 'disabled' : ''}>${state.submitting ? 'Зберігаємо запис...' : 'Підтвердити запис'}</button>`;

      document.getElementById('maDate').addEventListener('change', (e) => {
        if (e.target.value) {
          state.date = e.target.value;
          loadSlotsForDate(state.date);
        }
      });
      document.getElementById('maName').addEventListener('input', (e) => { state.clientName = e.target.value; syncTelegramChrome(); });
      document.getElementById('maPhone').addEventListener('input', (e) => { state.phone = e.target.value; syncTelegramChrome(); });
      document.getElementById('maPlate').addEventListener('input', (e) => { state.carPlate = e.target.value; });
      document.getElementById('maComment').addEventListener('input', (e) => { state.comment = e.target.value; });
      const confirmBtn = document.getElementById('btnConfirmBooking');
      if (confirmBtn) confirmBtn.addEventListener('click', submitBooking);
    }

    renderEstimateBar();
    syncTelegramChrome();
  }

  function renderAll() {
    renderStepsBar();
    renderStepPanel();
  }

  function bindGlobalEvents() {
    document.getElementById('stepsBar').addEventListener('click', (e) => {
      const btn = e.target.closest('.step-tab');
      if (!btn || btn.disabled) return;
      const idx = Number(btn.dataset.step);
      if (idx < state.activeStep) {
        resetFromStep(idx);
        renderAll();
      }
    });

    document.getElementById('stepPanel').addEventListener('click', (e) => {
      const carBtn = e.target.closest('[data-pick-car]');
      if (carBtn) {
        state.carType = CFG.carTypes.find(c => c.id === carBtn.dataset.pickCar) || null;
        state.activeStep = 1;
        renderAll();
        return;
      }

      const radBtn = e.target.closest('[data-pick-rad]');
      if (radBtn) {
        state.radius = radBtn.dataset.pickRad;
        state.activeStep = 2;
        renderAll();
        return;
      }

      const diskBtn = e.target.closest('[data-pick-disk]');
      if (diskBtn) {
        state.diskType = CFG.diskTypes.find(d => d.id === diskBtn.dataset.pickDisk) || null;
        state.activeStep = 3;
        renderAll();
        return;
      }

      const srvBtn = e.target.closest('[data-pick-srv]');
      if (srvBtn) {
        state.service = CFG.services.find(s => s.id === srvBtn.dataset.pickSrv) || null;
        state.wheelCount = state.service?.defaultWheels || 4;
        state.activeStep = 4;
        renderAll();
        return;
      }

      const whBtn = e.target.closest('[data-pick-wheels]');
      if (whBtn) {
        state.wheelCount = Number(whBtn.dataset.pickWheels) || 4;
        renderAll();
        return;
      }

      if (e.target.closest('#btnToSummary')) {
        state.activeStep = 5;
        if (!state.date) state.date = localYMD(0);
        renderStepsBar();
        loadSlotsForDate(state.date);
        return;
      }

      const dateChip = e.target.closest('[data-pick-date]');
      if (dateChip) {
        state.date = dateChip.dataset.pickDate;
        loadSlotsForDate(state.date);
        return;
      }

      const slotBtn = e.target.closest('[data-pick-time]');
      if (slotBtn) {
        haptic('select');
        state.time = slotBtn.dataset.pickTime;
        document.querySelectorAll('#stepPanel [data-pick-time]').forEach((b) => {
          b.classList.toggle('selected', b === slotBtn);
        });
        syncTelegramChrome();
      }
    });

    document.getElementById('stepPanel').addEventListener('change', (e) => {
      const cb = e.target.closest('[data-extra-cb]');
      if (cb) {
        const id = cb.dataset.extraCb;
        if (cb.checked) state.extras.add(id);
        else state.extras.delete(id);
        renderStepPanel();
      }
    });
  }

  async function init() {
    initTelegramWebApp();
    try {
      const res = await fetch('./config.json?v=9', { cache: 'no-cache' });
      if (!res.ok) throw new Error('Не вдалося завантажити config.json');
      CFG = await res.json();
      const titleEl = document.getElementById('workshopTitle');
      if (titleEl && CFG.workshopName) titleEl.textContent = CFG.workshopName;
      bindGlobalEvents();
      renderAll();
    } catch (err) {
      document.getElementById('stepPanel').innerHTML = `<div class="slots-empty">Помилка завантаження: ${esc(err.message)}</div>`;
    }
  }

  window.addEventListener('DOMContentLoaded', init);
})();
