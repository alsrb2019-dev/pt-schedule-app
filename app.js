(function () {
  "use strict";

  var STORAGE_KEY = "schedule-app-data-v2";
  var WEEKDAY_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
  var DAY_MS = 86400000;

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function dateToKey(d) {
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function keyToDate(key) {
    var parts = key.split("-").map(Number);
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function startOfDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  function startOfToday() {
    return startOfDay(new Date());
  }

  function addDays(date, n) {
    var d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
  }

  function todayKey() {
    return dateToKey(new Date());
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function loadData() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (!parsed) return { bookings: {}, recurring: [], todos: {}, skips: {}, sales: {} };
      parsed.skips = parsed.skips || {};
      parsed.sales = parsed.sales || {};
      parsed.bookings = parsed.bookings || {};
      parsed.recurring = parsed.recurring || [];
      parsed.todos = parsed.todos || {};
      return parsed;
    } catch (e) {
      return { bookings: {}, recurring: [], todos: {}, skips: {}, sales: {} };
    }
  }

  function saveData() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      /* storage unavailable (private mode / quota) — ignore */
    }
  }

  var data = loadData();

  // ---- parsing quick-add text: "회원이름 [매주|격주] 요일/날짜 시간 [시간2]" ----

  function resolveYear(month, day) {
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    var now = new Date();
    var d = new Date(now.getFullYear(), month - 1, day);
    if (d.getMonth() !== month - 1) return null; // invalid day-of-month (e.g. 2/30)
    if (d < startOfToday()) d = new Date(now.getFullYear() + 1, month - 1, day);
    return d;
  }

  function findBareWeekday(text) {
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      var idx = WEEKDAY_NAMES.indexOf(ch);
      if (idx === -1) continue;
      var prev = text[i - 1];
      if (prev && /\d/.test(prev)) continue; // skip e.g. the "일" in "28일"
      return idx;
    }
    return -1;
  }

  function parseDateInfo(text) {
    var m = text.match(/(\d{1,2})\s*[\/.]\s*(\d{1,2})/);
    if (m) {
      var d1 = resolveYear(+m[1], +m[2]);
      if (d1) return { kind: "date", date: d1 };
    }
    m = text.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
    if (m) {
      var d2 = resolveYear(+m[1], +m[2]);
      if (d2) return { kind: "date", date: d2 };
    }
    if (/오늘/.test(text)) return { kind: "date", date: startOfToday() };
    if (/내일/.test(text)) return { kind: "date", date: addDays(startOfToday(), 1) };
    if (/모레/.test(text)) return { kind: "date", date: addDays(startOfToday(), 2) };

    m = text.match(/(?:매주|격주)\s*([일월화수목금토])/);
    if (m) return { kind: "weekday", weekday: WEEKDAY_NAMES.indexOf(m[1]) };

    var wd = findBareWeekday(text);
    if (wd !== -1) return { kind: "weekday", weekday: wd };

    return null;
  }

  // Pulls every time expression out of the text; `remaining` is the text without them,
  // so "14:00/19:00" can't be mistaken for a "00/19" date.
  function extractTimes(text) {
    var re = /(오전|오후)?\s*(?:(\d{1,2}):(\d{2})|(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?)/g;
    var times = [];
    var m;
    while ((m = re.exec(text)) !== null) {
      var ampm = m[1] === "오전" ? "am" : m[1] === "오후" ? "pm" : null;
      var hour, min, bare;
      if (m[2] !== undefined) {
        hour = +m[2];
        min = +m[3];
        bare = false;
      } else {
        hour = +m[4];
        min = m[5] ? +m[5] : 0;
        bare = true;
      }
      if (hour > 23 || min > 59) return { error: "시간 형식을 확인해주세요. 예) 14:00, 오후 2시" };
      if (ampm === "am" && hour === 12) hour = 0;
      if (ampm === "pm" && hour < 12) hour += 12;
      if (!ampm && bare && hour >= 1 && hour <= 7) hour += 12; // bare small hour → assume PM (evening session)
      times.push(pad2(hour) + ":" + pad2(min));
    }
    return { times: times, remaining: text.replace(re, " ") };
  }

  // A whole token that starts the schedule part; whole-token match keeps names like "김수현" safe.
  function isScheduleToken(tok) {
    if (/^\d/.test(tok)) return true;
    if (/^(매주|격주)/.test(tok)) return true;
    if (/^(오늘|내일|모레|오전|오후)$/.test(tok)) return true;
    if (/^[일월화수목금토](요일)?$/.test(tok)) return true;
    if (/^[일월화수목금토]요일/.test(tok)) return true;
    if (/^[일월화수목금토]{2,7}$/.test(tok)) return true;
    return false;
  }

  // "월 화 수", "월수금", "월,수,금", "월요일 수요일" → several weekly entries at once
  function parseMultiWeekdays(text, name, ext, rest) {
    if (/\d/.test(text) || /오늘|내일|모레/.test(text)) return null;
    var days = [];
    text.replace(/[,·/]/g, " ").replace(/요일/g, " ").replace(/매주|격주/g, " ").split(/\s+/).forEach(function (tok) {
      if (!tok) return;
      if (/^[일월화수목금토]+$/.test(tok)) {
        tok.split("").forEach(function (ch) {
          var i = WEEKDAY_NAMES.indexOf(ch);
          if (days.indexOf(i) === -1) days.push(i);
        });
      }
    });
    if (days.length < 2) return null;
    if (ext.error) return { error: ext.error };
    if (!ext.times.length) return { error: "시간을 알 수 없어요. 예) 김철수 월 수 금 14:00" };
    var times;
    if (ext.times.length === 1) times = days.map(function () { return ext.times[0]; });
    else if (ext.times.length === days.length) times = ext.times;
    else return { error: "요일마다 시간을 다르게 하려면 요일 수만큼 시간을 적어주세요. 예) 월 수 14:00 19:00" };
    var interval = /격주/.test(rest) ? 2 : 1;
    return {
      multi: days.map(function (wd, k) {
        return {
          name: name, recurring: true, weekday: wd, times: [times[k]], interval: interval,
          anchor: interval === 2 ? dateToKey(nextOccurrence(wd)) : null
        };
      })
    };
  }

  function parseQuickAdd(raw) {
    var name, rest;
    var commaIdx = raw.indexOf(",");
    var afterComma = commaIdx !== -1 ? raw.slice(commaIdx + 1) : "";
    var head = commaIdx !== -1 ? raw.slice(0, commaIdx).trim() : "";
    // "김철수, 월 14:00" uses the comma as the name boundary; "김철수 월 14:00, 19:00" does not
    var commaIsBoundary = head && afterComma.trim() && !/^\s*(오전|오후)?\s*\d{1,2}\s*(:\d{2}|시)/.test(afterComma) &&
      !/\s[일월화수목금토]+(요일)?$/.test(head);

    if (commaIsBoundary) {
      name = head;
      rest = afterComma.trim();
    } else {
      var tokens = raw.replace(/,/g, " ").trim().split(/\s+/);
      var i = 0;
      while (i < tokens.length && !isScheduleToken(tokens[i])) i++;
      name = tokens.slice(0, i).join(" ");
      rest = tokens.slice(i).join(" ");
    }
    if (!name) return { error: "회원 이름을 입력해주세요. 예) 김철수 월 14:00" };
    if (!rest) return { error: "요일/날짜와 시간을 입력해주세요. 예) 김철수 월 14:00" };

    var ext = extractTimes(rest);
    var multi = parseMultiWeekdays(ext.remaining !== undefined ? ext.remaining : rest, name, ext, rest);
    if (multi) return multi;
    var dateInfo = parseDateInfo(ext.remaining !== undefined ? ext.remaining : rest);
    if (!dateInfo) return { error: "요일이나 날짜를 알 수 없어요. 예) 월, 격주 월, 9/28, 오늘" };
    if (ext.error) return { error: ext.error };
    if (ext.times.length === 0) return { error: "시간을 알 수 없어요. 예) 14:00, 오후 2시" };
    if (ext.times.length > 2) return { error: "시간은 최대 2개까지 쓸 수 있어요. (한 주씩 번갈아 적용)" };

    var interval = /격주/.test(rest) ? 2 : 1;
    var repeat = /격주|매주/.test(rest);
    var alternating = ext.times.length === 2;
    if (alternating && interval === 2) {
      return { error: "격주와 시간 2개는 같이 쓸 수 없어요. 시간 2개는 매주 번갈아 적용돼요." };
    }

    if (dateInfo.kind === "weekday") {
      // biweekly / alternating need a fixed start week so the parity stays put
      var anchor = interval === 2 || alternating ? dateToKey(nextOccurrence(dateInfo.weekday)) : null;
      return { name: name, recurring: true, weekday: dateInfo.weekday, times: ext.times, interval: interval, anchor: anchor };
    }
    if (repeat || alternating) {
      return {
        name: name,
        recurring: true,
        weekday: dateInfo.date.getDay(),
        times: ext.times,
        interval: interval,
        anchor: dateToKey(dateInfo.date)
      };
    }
    return { name: name, recurring: false, date: dateInfo.date, time: ext.times[0] };
  }

  // ---- bookings ----

  function nextOccurrence(weekday) {
    var d = startOfToday();
    while (d.getDay() !== weekday) d = addDays(d, 1);
    return d;
  }

  function entryTimes(r) {
    return r.times && r.times.length ? r.times : [r.time];
  }

  // Time of this recurring entry on the given date, or null when it doesn't meet that day.
  function classTimeOn(r, dateObj) {
    if (r.weekday !== dateObj.getDay()) return null;
    var times = entryTimes(r);
    if (!r.anchor) return times[0];
    var diffDays = Math.round((startOfDay(dateObj) - keyToDate(r.anchor)) / DAY_MS);
    if (diffDays < 0) return null;
    var week = Math.round(diffDays / 7);
    if ((r.interval || 1) === 2) return week % 2 === 0 ? times[0] : null;
    return times[week % times.length];
  }

  function recurLabel(r) {
    if ((r.interval || 1) === 2) return "격주";
    return entryTimes(r).length > 1 ? "교대" : "매주";
  }

  function describeRecurring(r) {
    var w = WEEKDAY_NAMES[r.weekday] + "요일 ";
    var since = r.anchor ? " (" + formatDateShort(keyToDate(r.anchor)) + "부터)" : "";
    var times = entryTimes(r);
    if ((r.interval || 1) === 2) return "격주 " + w + times[0] + since;
    if (times.length > 1) return "매주 " + w + times.join(" / ") + " 교대" + since;
    return "매주 " + w + times[0] + since;
  }

  function recurringConflict(a, b) {
    if (a.weekday !== b.weekday) return false;
    var d = startOfToday();
    [a.anchor, b.anchor].forEach(function (k) {
      if (k && keyToDate(k) > d) d = keyToDate(k);
    });
    while (d.getDay() !== a.weekday) d = addDays(d, 1);
    for (var i = 0; i < 4; i++, d = addDays(d, 7)) {
      var ta = classTimeOn(a, d);
      var tb = classTimeOn(b, d);
      if (ta !== null && ta === tb) return true;
    }
    return false;
  }

  function isSkipped(id, key) {
    return (data.skips[key] || []).indexOf(id) !== -1;
  }

  function getEffectiveClasses(dateObj, includeCanceled) {
    var key = dateToKey(dateObj);
    var oneTime = (data.bookings[key] || []).map(function (b) {
      return { id: b.id, time: b.time, name: b.name, recurring: false, canceled: !!b.canceled };
    });
    var rec = [];
    data.recurring.forEach(function (r) {
      var t = classTimeOn(r, dateObj);
      if (t !== null) rec.push({ id: r.id, time: t, name: r.name, recurring: true, label: recurLabel(r), canceled: isSkipped(r.id, key) });
    });
    var all = oneTime.concat(rec);
    if (!includeCanceled) all = all.filter(function (c) { return !c.canceled; });
    return all.sort(function (a, b) {
      return a.time.localeCompare(b.time);
    });
  }

  function hasSlotConflict(parsed) {
    if (parsed.recurring) {
      return data.recurring.some(function (r) {
        return recurringConflict(r, parsed);
      });
    }
    return getEffectiveClasses(parsed.date).some(function (c) {
      return c.time === parsed.time;
    });
  }

  function registerBooking(parsed) {
    if (parsed.recurring) {
      data.recurring.push({
        id: uid(),
        name: parsed.name,
        weekday: parsed.weekday,
        time: parsed.times[0],
        times: parsed.times,
        interval: parsed.interval,
        anchor: parsed.anchor
      });
    } else {
      var key = dateToKey(parsed.date);
      if (!data.bookings[key]) data.bookings[key] = [];
      data.bookings[key].push({ id: uid(), time: parsed.time, name: parsed.name });
    }
    saveData();
  }

  function formatDateShort(date) {
    return date.getMonth() + 1 + "/" + date.getDate();
  }

  // ---- todos ----

  function getTodos(key) {
    if (!data.todos[key]) data.todos[key] = [];
    return data.todos[key];
  }

  function pruneEmptyDay(key) {
    if (data.bookings[key] && data.bookings[key].length === 0) delete data.bookings[key];
    if (data.todos[key] && data.todos[key].length === 0) delete data.todos[key];
  }

  // ---- view state ----

  var view = new Date();
  view.setDate(1);
  var selectedKey = todayKey();
  var mode = "week";
  try { mode = localStorage.getItem("schedule-view-mode") || "week"; } catch (e) {}
  function weekStartOf(d) { return addDays(startOfDay(d), -startOfDay(d).getDay()); }
  var weekStart = weekStartOf(new Date());

  var monthLabel = document.getElementById("monthLabel");
  var calendarGrid = document.getElementById("calendarGrid");
  var selectedDateLabel = document.getElementById("selectedDateLabel");
  var classList = document.getElementById("classList");
  var todoList = document.getElementById("todoList");
  var quickAddMsg = document.getElementById("quickAddMsg");

  var msgTimer = null;
  function showMsg(text, kind) {
    quickAddMsg.textContent = text;
    quickAddMsg.className = "quick-add-msg " + kind;
    clearTimeout(msgTimer);
    msgTimer = setTimeout(function () {
      quickAddMsg.textContent = "";
      quickAddMsg.className = "quick-add-msg";
    }, 5000);
  }

  function renderMonthLabel() {
    var sub = document.getElementById("rangeLabel");
    if (mode === "week") {
      var end = addDays(weekStart, 6);
      var wk = Math.floor((weekStart.getDate() + 6 - 1) / 7) + 1;
      var ref = addDays(weekStart, 3);
      monthLabel.textContent = (ref.getMonth() + 1) + "월 " + (Math.floor((ref.getDate() - 1) / 7) + 1) + "주차";
      sub.textContent = formatDateShort(weekStart).replace("/", ".") + " — " + formatDateShort(end).replace("/", ".");
    } else {
      monthLabel.textContent = view.getFullYear() + "년 " + (view.getMonth() + 1) + "월";
      sub.textContent = "MONTHLY";
    }
    document.querySelectorAll(".seg button").forEach(function (b) {
      b.classList.toggle("on", b.dataset.mode === mode);
    });
    calendarGrid.classList.toggle("week", mode === "week");
    document.querySelector(".weekdays").style.display = mode === "week" ? "none" : "";
  }

  function countClasses(d) { return getEffectiveClasses(d).length; }

  function renderStats() {
    var box = document.getElementById("monthStats");
    if (!box) return;
    var from, days;
    if (mode === "month") {
      from = new Date(view.getFullYear(), view.getMonth(), 1);
      days = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
    } else {
      from = weekStart; days = 7;
    }
    var today = startOfToday();
    var now = new Date();
    var nowHM = pad2(now.getHours()) + ":" + pad2(now.getMinutes());
    var done = 0, plan = 0, canc = 0, per = {};
    for (var i = 0; i < days; i++) {
      var d = addDays(from, i);
      getEffectiveClasses(d, true).forEach(function (c) {
        if (c.canceled) { canc++; return; }
        var past = d < today || (+d === +today && c.time <= nowHM);
        if (past) { done++; per[c.name] = (per[c.name] || 0) + 1; } else plan++;
      });
    }
    var label = mode === "month" ? (view.getMonth() + 1) + "월" : "이번 주";
    var names = Object.keys(per).sort(function (a, b) { return per[b] - per[a]; });
    box.innerHTML =
      '<p class="stats-eyebrow">' + (mode === "month" ? "MONTHLY REPORT" : "WEEKLY REPORT") + '</p>' +
      '<div class="stats-main"><span class="stats-num">' + done + '</span><span class="stats-unit">회</span>' +
      '<span class="stats-cap">' + label + ' 진행한 수업</span></div>' +
      '<div class="stats-row"><span>예정 <b>' + plan + '</b></span><span>취소 <b>' + canc + '</b></span><span>합계 <b>' + (done + plan) + '</b></span></div>' +
      (names.length ? '<div class="stats-members">' + names.map(function (n) {
        return '<span class="stats-m"><em>' + escapeHtml(n) + '</em>' + per[n] + '회</span>';
      }).join("") + '</div>' : '') +
      (mode === "month" ? salesHtml() : '');
    if (mode === "month") bindSales(box);
  }

  // ---- 매출 ----

  function monthKey() { return view.getFullYear() + "-" + pad2(view.getMonth() + 1); }
  function won(n) {
    if (n >= 10000 && n % 10000 === 0) return (n / 10000).toLocaleString("ko-KR") + "만원";
    return n.toLocaleString("ko-KR") + "원";
  }
  function parseWon(t) {
    t = String(t).replace(/[,\s원]/g, "");
    var m = t.match(/^(\d+(?:\.\d+)?)만(\d+)?$/);
    if (m) return Math.round(parseFloat(m[1]) * 10000) + (m[2] ? +m[2] : 0);
    return /^\d+$/.test(t) ? +t : NaN;
  }

  function salesHtml() {
    var list = (data.sales[monthKey()] || []).slice().sort(function (a, b) { return a.date.localeCompare(b.date); });
    var total = list.reduce(function (a, x) { return a + x.amount; }, 0);
    return '<div class="sales">' +
      '<div class="sales-head"><p class="stats-eyebrow">REVENUE · 매출</p><button type="button" class="sales-add" data-sales-add>+ 매출 기입</button></div>' +
      '<div class="stats-main"><span class="stats-num sm">' + won(total) + '</span><span class="stats-cap">' + list.length + '건</span></div>' +
      (list.length ? '<ul class="sales-list">' + list.map(function (x) {
        var d = keyToDate(x.date);
        return '<li><span class="s-date">' + (d.getMonth() + 1) + '.' + d.getDate() + '</span>' +
          '<span class="s-name">' + escapeHtml(x.name) + (x.memo ? '<small>' + escapeHtml(x.memo) + '</small>' : '') + '</span>' +
          '<span class="s-amt">' + won(x.amount) + '</span>' +
          '<button type="button" class="s-del" data-sales-del="' + x.id + '" aria-label="삭제">×</button></li>';
      }).join("") + '</ul>' : '<p class="sales-empty">아직 기입한 매출이 없어요</p>') +
      '</div>';
  }

  function bindSales(box) {
    var add = box.querySelector("[data-sales-add]");
    if (add) add.onclick = openSalesSheet;
    box.querySelectorAll("[data-sales-del]").forEach(function (b) {
      b.onclick = function () {
        if (!confirm("이 매출 기록을 삭제할까요?")) return;
        var mk = monthKey();
        data.sales[mk] = (data.sales[mk] || []).filter(function (x) { return x.id !== b.dataset.salesDel; });
        if (!data.sales[mk].length) delete data.sales[mk];
        saveData(); renderStats();
      };
    });
  }

  function openSalesSheet() {
    var today = startOfToday();
    var inMonth = today.getFullYear() === view.getFullYear() && today.getMonth() === view.getMonth();
    var defDate = dateToKey(inMonth ? today : new Date(view.getFullYear(), view.getMonth(), 1));
    var names = memberNames();
    var html = '<p class="sheet-eyebrow">REVENUE</p>' +
      '<h3 class="sheet-title">' + (view.getMonth() + 1) + '월 매출 기입</h3>' +
      '<form id="salesForm" class="sheet-form">' +
      '<div class="sheet-row"><input id="slDate" type="date" value="' + defDate + '" required />' +
      '<input id="slName" type="text" placeholder="회원 이름" maxlength="40" required autocomplete="off" /></div>' +
      (names.length ? '<div class="chips in-sheet">' + chipsHtml(names) + '</div>' : '') +
      '<div class="sheet-row"><input id="slAmt" type="text" inputmode="numeric" placeholder="금액 (예: 150만, 1500000)" required autocomplete="off" /></div>' +
      '<div class="quick-amts">' + ["50만", "100만", "150만", "200만"].map(function (a) { return '<button type="button" class="chip" data-amt="' + a + '">' + a + '</button>'; }).join("") + '</div>' +
      '<div class="sheet-row"><input id="slMemo" type="text" placeholder="메모 (예: 30회 신규, 10회 재등록)" maxlength="40" autocomplete="off" /></div>' +
      '<button type="submit" class="sheet-btn primary solid">저장하기</button>' +
      '</form><button type="button" class="sheet-close" data-close>닫기</button>';
    openSheet(html);
    var nameIn = document.getElementById("slName");
    sheetBody.querySelectorAll(".chips .chip").forEach(function (ch) {
      ch.onclick = function () {
        nameIn.value = ch.dataset.name;
        sheetBody.querySelectorAll(".chips .chip").forEach(function (x) { x.classList.toggle("on", x === ch); });
      };
    });
    sheetBody.querySelectorAll("[data-amt]").forEach(function (b) {
      b.onclick = function () { document.getElementById("slAmt").value = b.dataset.amt; };
    });
    document.getElementById("salesForm").onsubmit = function (e) {
      e.preventDefault();
      var amt = parseWon(document.getElementById("slAmt").value);
      if (!(amt > 0)) { alert("금액을 숫자로 입력해주세요. 예) 150만, 1500000"); return; }
      var date = document.getElementById("slDate").value;
      var mk = date.slice(0, 7);
      if (!data.sales[mk]) data.sales[mk] = [];
      data.sales[mk].push({ id: uid(), date: date, name: nameIn.value.trim(), amount: amt, memo: document.getElementById("slMemo").value.trim() });
      saveData(); closeSheet();
      var d = keyToDate(date);
      view = new Date(d.getFullYear(), d.getMonth(), 1);
      renderCalendar();
      showMsg(nameIn.value.trim() + "님 " + won(amt) + " 매출 기입완료", "success");
    };
  }

  function renderHero() {
    var now = new Date();
    var el = document.getElementById("heroDate");
    if (el) el.textContent = (now.getMonth() + 1) + "월 " + now.getDate() + "일 " + WEEKDAY_NAMES[now.getDay()] + "요일";
    var c = countClasses(now);
    var sub = document.getElementById("heroSub");
    if (sub) sub.textContent = c ? "오늘 수업 " + c + "개가 있어요" : "오늘은 수업이 없어요";
  }

  function renderCalendar() {
    renderMonthLabel();
    renderHero();
    renderStats();
    calendarGrid.innerHTML = "";

    var year = view.getFullYear();
    var month = view.getMonth();
    var firstDow = new Date(year, month, 1).getDay();
    var daysInMonth = new Date(year, month + 1, 0).getDate();
    var daysInPrevMonth = new Date(year, month, 0).getDate();
    var todayStr = todayKey();

    var cells = [];
    if (mode === "week") {
      for (var w = 0; w < 7; w++) cells.push({ date: addDays(weekStart, w), otherMonth: false, week: true });
    } else {
    for (var i = firstDow - 1; i >= 0; i--) {
      cells.push({ date: new Date(year, month - 1, daysInPrevMonth - i), otherMonth: true });
    }
    for (var d = 1; d <= daysInMonth; d++) {
      cells.push({ date: new Date(year, month, d), otherMonth: false });
    }
    while (cells.length % 7 !== 0) {
      var next = cells.length - (firstDow + daysInMonth) + 1;
      cells.push({ date: new Date(year, month + 1, next), otherMonth: true });
    }
    }

    cells.forEach(function (cell) {
      var key = dateToKey(cell.date);
      var dow = cell.date.getDay();
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "day-cell";
      if (cell.otherMonth) btn.classList.add("other-month");
      if (dow === 0) btn.classList.add("sunday");
      if (dow === 6) btn.classList.add("saturday");
      if (dow === 0 || dow === 6) btn.classList.add("off");
      if (key === todayStr) btn.classList.add("today");
      if (key === selectedKey) btn.classList.add("selected");
      btn.dataset.key = key;

      if (cell.week) {
        var wd = document.createElement("span");
        wd.className = "wk-name";
        wd.textContent = WEEKDAY_NAMES[dow];
        btn.appendChild(wd);
      }
      var num = document.createElement("span");
      num.className = "day-num";
      num.textContent = cell.date.getDate();
      btn.appendChild(num);

      var hasClass = getEffectiveClasses(cell.date).length > 0;
      var hasTodo = data.todos[key] && data.todos[key].length > 0;

      var dotRow = document.createElement("span");
      dotRow.className = "dot-row";
      if (hasClass) {
        var e = document.createElement("span");
        e.className = "dot event";
        dotRow.appendChild(e);
      }
      if (hasTodo) {
        var t = document.createElement("span");
        t.className = "dot todo";
        dotRow.appendChild(t);
      }
      btn.appendChild(dotRow);
      if (!cell.week && (dow === 0 || dow === 6) && !hasClass) {
        dotRow.innerHTML = '<span class="off-tag">휴무</span>';
      }
      if (cell.week) {
        var n = countClasses(cell.date);
        var cnt = document.createElement("span");
        cnt.className = "wk-count";
        cnt.textContent = n ? n + "회" : (dow === 0 || dow === 6) ? "휴무" : "·";
        btn.appendChild(cnt);
        dotRow.style.display = "none";
      }

      btn.addEventListener("click", function () {
        selectedKey = key;
        var clicked = cell.date;
        if (mode === "month" && (clicked.getMonth() !== view.getMonth() || clicked.getFullYear() !== view.getFullYear())) {
          view = new Date(clicked.getFullYear(), clicked.getMonth(), 1);
        }
        renderCalendar();
        renderDayPanel();
      });

      calendarGrid.appendChild(btn);
    });
  }

  function formatSelectedLabel(key) {
    var d = keyToDate(key);
    var label = d.getMonth() + 1 + "월 " + d.getDate() + "일 (" + WEEKDAY_NAMES[d.getDay()] + ")";
    if (key === todayKey()) label += " · 오늘";
    return label;
  }

  function renderDayPanel() {
    selectedDateLabel.textContent = formatSelectedLabel(selectedKey);
    var cntEl = document.getElementById("dayCount");
    if (cntEl) {
      var n0 = getEffectiveClasses(keyToDate(selectedKey)).length;
      var t0 = (data.todos[selectedKey] || []).filter(function (x) { return !x.done; }).length;
      var dw0 = keyToDate(selectedKey).getDay();
      cntEl.textContent = ((dw0 === 0 || dw0 === 6) && !n0 ? "휴무 · " : "수업 " + n0 + " · ") + "할 일 " + t0;
    }
    var dateObj = keyToDate(selectedKey);
    renderTimeline(dateObj);

    var todos = getTodos(selectedKey);
    todoList.innerHTML = "";
    if (todos.length === 0) {
      todoList.innerHTML = '<li class="empty-hint">할 일이 없습니다</li>';
    } else {
      todos.forEach(function (todo) {
        var li = document.createElement("li");
        li.className = "item-row" + (todo.done ? " done" : "");
        var check = document.createElement("button");
        check.type = "button";
        check.className = "checkbox" + (todo.done ? " checked" : "");
        check.addEventListener("click", function () {
          todo.done = !todo.done;
          saveData();
          renderDayPanel();
        });
        var textSpan = document.createElement("span");
        textSpan.className = "item-text";
        textSpan.textContent = todo.text;
        var delBtn = document.createElement("button");
        delBtn.className = "delete-btn";
        delBtn.type = "button";
        delBtn.textContent = "×";
        delBtn.addEventListener("click", function () {
          data.todos[selectedKey] = getTodos(selectedKey).filter(function (x) {
            return x.id !== todo.id;
          });
          pruneEmptyDay(selectedKey);
          saveData();
          renderCalendar();
          renderDayPanel();
        });
        li.appendChild(check);
        li.appendChild(textSpan);
        li.appendChild(delBtn);
        todoList.appendChild(li);
      });
    }
  }

  // ---- timeline ----

  function hourOf(t) { return parseInt(t.split(":")[0], 10); }

  function renderTimeline(dateObj) {
    var key = dateToKey(dateObj);
    var classes = getEffectiveClasses(dateObj, true);
    var dw = dateObj.getDay();
    var minH = 10, maxH = 21;
    classes.forEach(function (c) { minH = Math.min(minH, hourOf(c.time)); maxH = Math.max(maxH, hourOf(c.time)); });
    classList.innerHTML = "";
    if ((dw === 0 || dw === 6) && !classes.length) {
      var off = document.createElement("li");
      off.className = "empty-hint off-hint";
      off.textContent = "휴무일 · 보강은 빈 시간을 눌러 등록하세요";
      classList.appendChild(off);
    }
    for (var h = minH; h <= maxH; h++) {
      var inHour = classes.filter(function (c) { return hourOf(c.time) === h; });
      if (!inHour.length) {
        var slot = document.createElement("li");
        slot.className = "slot-row";
        slot.innerHTML = '<span class="slot-time">' + pad2(h) + ':00</span><span class="slot-empty">비어 있음</span><span class="slot-plus">+</span>';
        (function (hh) {
          slot.addEventListener("click", function () { openAddSheet(key, pad2(hh) + ":00"); });
        })(h);
        classList.appendChild(slot);
        continue;
      }
      inHour.forEach(function (c) { classList.appendChild(classRow(c, key)); });
    }
  }

  function classRow(c, key) {
    var li = document.createElement("li");
    li.className = "item-row class-row" + (c.canceled ? " canceled" : "");
    var timeSpan = document.createElement("span");
    timeSpan.className = "item-time";
    timeSpan.textContent = c.time;
    var textSpan = document.createElement("span");
    textSpan.className = "item-text";
    textSpan.textContent = c.name;
    li.appendChild(timeSpan);
    li.appendChild(textSpan);
    var badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = c.canceled ? "취소됨" : c.recurring ? c.label : "1회";
    li.appendChild(badge);
    var btn = document.createElement("button");
    btn.type = "button";
    if (c.canceled) {
      btn.className = "restore-btn";
      btn.textContent = "복구";
      btn.addEventListener("click", function () { restoreClass(c, key); });
    } else {
      btn.className = "delete-btn";
      btn.textContent = "×";
      btn.setAttribute("aria-label", "취소");
      btn.addEventListener("click", function () { openCancelSheet(c, key); });
    }
    li.appendChild(btn);
    return li;
  }

  function refresh() { saveData(); renderCalendar(); renderDayPanel(); }

  function cancelOne(c, key) {
    if (c.recurring) {
      if (!data.skips[key]) data.skips[key] = [];
      if (data.skips[key].indexOf(c.id) === -1) data.skips[key].push(c.id);
    } else {
      (data.bookings[key] || []).forEach(function (b) { if (b.id === c.id) b.canceled = true; });
    }
  }

  function restoreClass(c, key) {
    if (c.recurring) {
      data.skips[key] = (data.skips[key] || []).filter(function (id) { return id !== c.id; });
      if (!data.skips[key].length) delete data.skips[key];
    } else {
      (data.bookings[key] || []).forEach(function (b) { if (b.id === c.id) delete b.canceled; });
    }
    refresh();
    showMsg(c.name + "님 수업을 복구했어요", "success");
  }

  function cancelWeek(name, key) {
    var ws = weekStartOf(keyToDate(key));
    var n = 0;
    for (var i = 0; i < 7; i++) {
      var d = addDays(ws, i), k = dateToKey(d);
      getEffectiveClasses(d).forEach(function (c) {
        if (c.name === name) { cancelOne(c, k); n++; }
      });
    }
    return n;
  }

  // ---- bottom sheet ----

  var sheet = document.getElementById("sheet");
  var sheetBody = document.getElementById("sheetBody");
  function openSheet(html) {
    sheetBody.innerHTML = html;
    sheet.classList.add("open");
  }
  function closeSheet() { sheet.classList.remove("open"); }
  sheet.addEventListener("click", function (e) {
    if (e.target === sheet || e.target.closest("[data-close]")) closeSheet();
  });

  function escapeHtml(t) {
    return String(t).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function dayTitle(key) {
    var d = keyToDate(key);
    return (d.getMonth() + 1) + "월 " + d.getDate() + "일 (" + WEEKDAY_NAMES[d.getDay()] + ")";
  }

  function openCancelSheet(c, key) {
    var d = keyToDate(key);
    var html = '<p class="sheet-eyebrow">CANCEL</p>' +
      '<h3 class="sheet-title">' + escapeHtml(c.name) + '님 · ' + c.time + '</h3>' +
      '<p class="sheet-sub">' + dayTitle(key) + '</p>' +
      '<button type="button" class="sheet-btn primary" data-act="day">당일만 취소<small>' + dayTitle(key) + ' 수업만 빠져요</small></button>' +
      '<button type="button" class="sheet-btn" data-act="week">이번 주만 취소<small>이번 주 ' + escapeHtml(c.name) + '님 수업이 모두 빠져요</small></button>' +
      (c.recurring
        ? '<button type="button" class="sheet-btn danger" data-act="all">반복 일정 전체 삭제<small>매주 ' + WEEKDAY_NAMES[d.getDay()] + '요일 일정이 사라져요</small></button>'
        : '<button type="button" class="sheet-btn danger" data-act="all">기록 완전 삭제<small>취소 기록도 남기지 않아요</small></button>') +
      '<button type="button" class="sheet-close" data-close>닫기</button>';
    openSheet(html);
    sheetBody.querySelector('[data-act="day"]').onclick = function () {
      cancelOne(c, key); closeSheet(); refresh();
      showMsg(dayTitle(key) + " " + c.name + "님 수업 취소", "success");
    };
    sheetBody.querySelector('[data-act="week"]').onclick = function () {
      var n = cancelWeek(c.name, key); closeSheet(); refresh();
      showMsg("이번 주 " + c.name + "님 수업 " + n + "회 취소", "success");
    };
    sheetBody.querySelector('[data-act="all"]').onclick = function () {
      if (c.recurring) {
        if (!confirm(c.name + "님의 반복 일정을 전체 삭제할까요?")) return;
        data.recurring = data.recurring.filter(function (r) { return r.id !== c.id; });
      } else {
        data.bookings[key] = (data.bookings[key] || []).filter(function (b) { return b.id !== c.id; });
        pruneEmptyDay(key);
      }
      closeSheet(); refresh();
    };
  }

  function memberNames() {
    var count = {};
    data.recurring.forEach(function (r) { count[r.name] = (count[r.name] || 0) + 3; });
    Object.keys(data.bookings).forEach(function (k) {
      data.bookings[k].forEach(function (b) { count[b.name] = (count[b.name] || 0) + 1; });
    });
    return Object.keys(count).sort(function (a, b) { return count[b] - count[a] || a.localeCompare(b); });
  }

  function chipsHtml(names) {
    return names.map(function (n) {
      return '<button type="button" class="chip" data-name="' + escapeHtml(n) + '">' + escapeHtml(n) + '</button>';
    }).join("");
  }

  function openAddSheet(key, time) {
    var d = keyToDate(key);
    var names = memberNames();
    var html = '<p class="sheet-eyebrow">NEW SESSION</p>' +
      '<h3 class="sheet-title">' + dayTitle(key) + '</h3>' +
      '<form id="addSheetForm" class="sheet-form">' +
      '<div class="sheet-row"><input id="asTime" type="time" class="time-input" value="' + time + '" required />' +
      '<input id="asName" type="text" placeholder="회원 이름" maxlength="40" required autocomplete="off" /></div>' +
      (names.length ? '<div class="chips in-sheet">' + chipsHtml(names) + '</div>' : '') +
      '<div class="seg small"><button type="button" class="on" data-rep="once">이번만</button><button type="button" data-rep="weekly">매주 ' + WEEKDAY_NAMES[d.getDay()] + '요일</button></div>' +
      '<button type="submit" class="sheet-btn primary solid">등록하기</button>' +
      '</form><button type="button" class="sheet-close" data-close>닫기</button>';
    openSheet(html);
    var rep = "once";
    var nameIn = document.getElementById("asName");
    sheetBody.querySelectorAll(".chip").forEach(function (ch) {
      ch.onclick = function () {
        nameIn.value = ch.dataset.name;
        sheetBody.querySelectorAll(".chip").forEach(function (x) { x.classList.toggle("on", x === ch); });
      };
    });
    sheetBody.querySelectorAll("[data-rep]").forEach(function (b) {
      b.onclick = function () {
        rep = b.dataset.rep;
        sheetBody.querySelectorAll("[data-rep]").forEach(function (x) { x.classList.toggle("on", x === b); });
      };
    });
    document.getElementById("addSheetForm").onsubmit = function (e) {
      e.preventDefault();
      var name = nameIn.value.trim();
      var t = document.getElementById("asTime").value;
      if (!name || !t) return;
      var parsed = rep === "weekly"
        ? { name: name, recurring: true, weekday: d.getDay(), times: [t], interval: 1, anchor: key }
        : { name: name, recurring: false, date: d, time: t };
      if (hasSlotConflict(parsed)) { showMsg(dayTitle(key) + " " + t + "에 이미 수업이 있어요", "error"); return; }
      registerBooking(parsed);
      closeSheet(); refresh(); renderChips();
      showMsg(name + "님 " + (rep === "weekly" ? "매주 " + WEEKDAY_NAMES[d.getDay()] + "요일 " : dayTitle(key) + " ") + t + " 등록완료", "success");
    };
  }

  // ---- member chips (dock) ----

  function renderChips() {
    var box = document.getElementById("memberChips");
    if (!box) return;
    var names = memberNames();
    box.innerHTML = chipsHtml(names);
    box.style.display = names.length ? "" : "none";
    box.querySelectorAll(".chip").forEach(function (ch) {
      ch.onclick = function () {
        var input = document.getElementById("quickAddInput");
        input.value = ch.dataset.name + " ";
        input.focus();
      };
    });
  }

  // ---- 백업 ----

  function backupName() {
    var d = new Date();
    return "FITPLAN_백업_" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + ".json";
  }

  function exportBackup() {
    var json = JSON.stringify({ app: "FIT PLAN", version: 1, savedAt: new Date().toISOString(), data: data }, null, 2);
    var name = backupName();
    var blob = new Blob([json], { type: "application/json" });
    var file = null;
    try { file = new File([blob], name, { type: "application/json" }); } catch (e) {}
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: name }).then(function () {
        markBackup();
      }).catch(function () {});
      return;
    }
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    markBackup();
  }

  function markBackup() {
    try { localStorage.setItem("schedule-last-backup", new Date().toISOString()); } catch (e) {}
    renderBackupInfo();
    showMsg("백업 파일을 저장했어요", "success");
  }

  function importBackup(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var obj = JSON.parse(reader.result);
        var d = obj && obj.data ? obj.data : obj;
        if (!d || !d.recurring || !d.bookings) throw new Error("bad");
        if (!confirm("백업 파일로 덮어쓸까요? 지금 앱에 있는 일정·매출은 백업 내용으로 바뀌어요.")) return;
        data = d;
        data.todos = data.todos || {};
        data.skips = data.skips || {};
        data.sales = data.sales || {};
        saveData();
        renderCalendar(); renderDayPanel(); renderChips();
        showMsg("백업을 불러왔어요", "success");
      } catch (e) {
        showMsg("FIT PLAN 백업 파일이 아니에요", "error");
      }
    };
    reader.readAsText(file);
  }

  function renderBackupInfo() {
    var el = document.getElementById("backupInfo");
    if (!el) return;
    var last = null;
    try { last = localStorage.getItem("schedule-last-backup"); } catch (e) {}
    if (!last) { el.textContent = "아직 백업한 적이 없어요"; el.className = "backup-info warn"; return; }
    var days = Math.floor((Date.now() - new Date(last).getTime()) / DAY_MS);
    var d = new Date(last);
    el.textContent = "마지막 백업 " + (d.getMonth() + 1) + "월 " + d.getDate() + "일" + (days >= 7 ? " · " + days + "일 지났어요" : "");
    el.className = "backup-info" + (days >= 7 ? " warn" : "");
  }

  document.getElementById("backupExport").addEventListener("click", exportBackup);
  document.getElementById("backupImport").addEventListener("click", function () {
    document.getElementById("backupFile").click();
  });
  document.getElementById("backupFile").addEventListener("change", function (e) {
    if (e.target.files && e.target.files[0]) importBackup(e.target.files[0]);
    e.target.value = "";
  });
  renderBackupInfo();

  // ---- events ----

  function shift(dir) {
    if (mode === "week") {
      weekStart = addDays(weekStart, 7 * dir);
      var keep = keyToDate(selectedKey).getDay();
      selectedKey = dateToKey(addDays(weekStart, keep));
      view = new Date(weekStart.getFullYear(), weekStart.getMonth(), 1);
      renderDayPanel();
    } else {
      view = new Date(view.getFullYear(), view.getMonth() + dir, 1);
    }
    renderCalendar();
  }
  document.getElementById("prevMonth").addEventListener("click", function () { shift(-1); });
  document.getElementById("nextMonth").addEventListener("click", function () { shift(1); });

  document.querySelectorAll(".seg button").forEach(function (b) {
    b.addEventListener("click", function () {
      mode = b.dataset.mode;
      try { localStorage.setItem("schedule-view-mode", mode); } catch (e) {}
      var sel = keyToDate(selectedKey);
      weekStart = weekStartOf(sel);
      view = new Date(sel.getFullYear(), sel.getMonth(), 1);
      renderCalendar();
    });
  });

  document.getElementById("todayBtn").addEventListener("click", function () {
    var now = new Date();
    view = new Date(now.getFullYear(), now.getMonth(), 1);
    weekStart = weekStartOf(now);
    selectedKey = todayKey();
    renderCalendar();
    renderDayPanel();
  });

  document.getElementById("quickAddForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var input = document.getElementById("quickAddInput");
    var raw = input.value.trim();
    if (!raw) return;

    var parsed = parseQuickAdd(raw);
    if (parsed.error) {
      showMsg(parsed.error, "error");
      return;
    }

    if (parsed.multi) {
      var ok = [], clash = [];
      parsed.multi.forEach(function (p) {
        if (hasSlotConflict(p)) clash.push(WEEKDAY_NAMES[p.weekday]);
        else { registerBooking(p); ok.push(WEEKDAY_NAMES[p.weekday] + " " + p.times[0]); }
      });
      renderChips();
      if (ok.length) input.value = "";
      var nm = parsed.multi[0].name;
      var msg = ok.length ? nm + "님 " + (parsed.multi[0].interval === 2 ? "격주 " : "매주 ") + ok.join(" · ") + " 등록완료" : "";
      if (clash.length) msg += (msg ? " / " : "") + clash.join("·") + "요일은 이미 수업이 있어 제외";
      showMsg(msg, ok.length ? "success" : "error");
      renderCalendar();
      renderDayPanel();
      return;
    }

    var label = parsed.recurring ? describeRecurring(parsed) : formatDateShort(parsed.date) + " " + parsed.time;

    if (hasSlotConflict(parsed)) {
      showMsg(label + "에 이미 다른 수업이 있어요.", "error");
      return;
    }

    registerBooking(parsed);
    renderChips();
    input.value = "";
    showMsg(parsed.name + "님 " + label + " 등록완료", "success");

    var targetDate = parsed.recurring
      ? parsed.anchor ? keyToDate(parsed.anchor) : nextOccurrence(parsed.weekday)
      : parsed.date;
    selectedKey = dateToKey(targetDate);
    view = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
    weekStart = weekStartOf(targetDate);
    renderHero();
    renderCalendar();
    renderDayPanel();
  });

  document.getElementById("todoForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var titleInput = document.getElementById("todoTitle");
    var text = titleInput.value.trim();
    if (!text) return;
    getTodos(selectedKey).push({ id: uid(), text: text, done: false });
    saveData();
    titleInput.value = "";
    renderCalendar();
    renderDayPanel();
  });

  renderCalendar();
  renderDayPanel();
  renderChips();

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js").catch(function () {
        /* offline caching is best-effort */
      });
    });
  }
})();
