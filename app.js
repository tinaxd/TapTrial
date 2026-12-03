/* TapTrial — local-only, jQuery + Bootstrap */
(function ($) {
  'use strict';

  var STORAGE_KEY = 'habit-tracker.v1';
  var COLORS = ['#4b6bfb', '#2f9e6b', '#e8833a', '#9b5de5', '#0ea5b7', '#e0457b', '#c9a227', '#55606e'];
  var WINDOW = { day: 1, week: 7, month: 30 };
  var WINDOW_LABEL = { day: 'today', week: 'last 7 days', month: 'last 30 days' };
  var WINDOW_PHRASE = { day: 'each day', week: 'any 7-day stretch', month: 'any 30-day stretch' };
  var STRIP_DAYS = 14;

  // Scoring constants
  var GAIN = 3;              // per successful day (≈ 34 days of consistency to reach 100)
  var POS_LOSS_MIN = 2;      // build habit missed: base drop
  var POS_LOSS_EXTRA = 4;    // ...plus up to this much depending on how far behind
  var NEG_LOSS_MIN = 3;      // quit habit slipped over the limit: base drop
  var NEG_LOSS_EXTRA = 3;    // ...plus up to this much depending on how far over

  var state = { habits: [] };
  var filter = 'all';
  var lastAction = null;
  var editingColor = COLORS[0];
  var habitModal, helpModal, confirmModal, toast;
  var pendingDeleteId = null;
  var renderedDay = todayKey();

  /* ---------- Date helpers (local time) ---------- */
  function startOfDay(d) { d = new Date(d); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  function keyOf(d) {
    d = new Date(d);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function todayKey() { return keyOf(new Date()); }
  function daysBetween(a, b) { return Math.round((startOfDay(b) - startOfDay(a)) / 864e5); }

  /* ---------- Storage ---------- */
  function load() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var data = JSON.parse(raw);
        if (data && Array.isArray(data.habits)) state = sanitize(data);
      }
    } catch (e) { /* storage unavailable — run in memory */ }
  }
  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  }
  function sanitize(data) {
    var habits = [];
    $.each(data.habits || [], function (_, h) {
      if (!h || typeof h.name !== 'string') return;
      var period = WINDOW[h.period] ? h.period : 'day';
      var type = h.type === 'negative' ? 'negative' : 'positive';
      var count = parseInt(h.count, 10);
      if (isNaN(count)) count = 1;
      count = Math.max(type === 'negative' ? 0 : 1, Math.min(999, count));
      habits.push({
        id: String(h.id || uid()),
        name: h.name.slice(0, 60),
        type: type,
        count: count,
        period: period,
        color: /^#[0-9a-f]{6}$/i.test(h.color) ? h.color : COLORS[0],
        createdAt: Number(h.createdAt) || Date.now(),
        logs: $.grep($.map(h.logs || [], Number), function (t) { return t > 0; }).sort(function (a, b) { return a - b; })
      });
    });
    return { habits: habits };
  }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  /* ---------- Scoring engine ---------- */
  function countsByDay(habit) {
    var map = {};
    $.each(habit.logs, function (_, t) { var k = keyOf(t); map[k] = (map[k] || 0) + 1; });
    return map;
  }

  function windowCount(counts, start, day, w) {
    var from = Math.max(0, daysBetween(start, day) - w + 1);
    var total = 0;
    var elapsed = 0;
    for (var i = from; i <= daysBetween(start, day); i++) {
      total += counts[keyOf(addDays(start, i))] || 0;
      elapsed++;
    }
    return { total: total, elapsed: elapsed };
  }

  /**
   * Replays the habit's history day by day and returns the score timeline.
   * Past days are always judged. Today is judged only if it already helps a
   * build habit (goal reached) or already hurts a quit habit (slip over limit).
   */
  function evaluate(habit) {
    var counts = countsByDay(habit);
    var start = startOfDay(habit.createdAt);
    var today = startOfDay(new Date());
    var w = WINDOW[habit.period];
    var score = 0;
    var timeline = {};
    var total = Math.max(0, daysBetween(start, today));

    for (var i = 0; i <= total; i++) {
      var day = addDays(start, i);
      var isToday = i === total;
      var win = windowCount(counts, start, day, w);
      var delta = 0;

      if (habit.type === 'positive') {
        var expected = habit.count * win.elapsed / w; // pro-rated while the habit is younger than its window
        if (win.total >= expected - 1e-9) {
          delta = GAIN;
        } else if (!isToday) {
          var ratio = expected > 0 ? win.total / expected : 0;
          delta = -(POS_LOSS_MIN + POS_LOSS_EXTRA * (1 - ratio));
        }
      } else {
        var slippedToday = (counts[keyOf(day)] || 0) > 0;
        if (win.total > habit.count) {
          if (slippedToday) {
            var excess = win.total - habit.count;
            delta = -(NEG_LOSS_MIN + NEG_LOSS_EXTRA * Math.min(1, excess / Math.max(1, habit.count)));
          } // over the limit but clean today: hold
        } else if (!isToday) {
          delta = GAIN;
        }
      }

      score = Math.max(0, Math.min(100, score + delta));
      timeline[keyOf(day)] = score;
    }

    var cur = windowCount(counts, start, today, w);
    var weekAgo = timeline[keyOf(addDays(today, -7))];
    if (weekAgo === undefined) weekAgo = 0;

    return {
      score: score,
      trend: score - weekAgo,
      counts: counts,
      windowTotal: cur.total,
      expectedNow: habit.type === 'positive' ? habit.count * cur.elapsed / w : habit.count,
      onTrack: habit.type === 'positive' ? cur.total >= habit.count * cur.elapsed / w - 1e-9 : cur.total <= habit.count
    };
  }

  function levelOf(score) {
    if (score >= 100) return 'Mastered';
    if (score >= 80) return 'Rock solid';
    if (score >= 60) return 'Strong';
    if (score >= 40) return 'Building';
    if (score >= 20) return 'Forming';
    return 'Getting started';
  }

  /* ---------- Rendering ---------- */
  function goalText(h) {
    var per = 'per ' + h.period;
    if (h.type === 'positive') return 'At least ' + h.count + ' ' + times(h.count) + ' ' + per;
    if (h.count === 0) return 'Never — zero tolerance';
    return 'At most ' + h.count + ' ' + times(h.count) + ' ' + per;
  }
  function times(n) { return n === 1 ? 'time' : 'times'; }

  function ringSvg(score) {
    var r = 32, c = 2 * Math.PI * r;
    var off = c * (1 - score / 100);
    return '<svg viewBox="0 0 76 76" aria-hidden="true">' +
      '<circle class="track" cx="38" cy="38" r="' + r + '" fill="none" stroke-width="7"/>' +
      '<circle class="bar" cx="38" cy="38" r="' + r + '" fill="none" stroke-width="7" stroke-linecap="round" ' +
      'stroke-dasharray="' + c.toFixed(2) + '" stroke-dashoffset="' + off.toFixed(2) + '"/></svg>';
  }

  function renderHabit(h) {
    var ev = evaluate(h);
    var s = Math.round(ev.score);
    var $card = $('<article class="habit">').attr('data-id', h.id).css('--accent', h.color);

    // Score ring
    var $ring = $('<div class="ring">').attr({ role: 'img', 'aria-label': 'Score ' + s + ' out of 100' })
      .html(ringSvg(ev.score));
    $ring.append($('<div class="ring-label">')
      .append($('<span class="ring-score">').text(s))
      .append($('<span class="ring-max">').text('/ 100')));

    // Body
    var $body = $('<div class="habit-body">');
    var trendCls = ev.trend > 0.5 ? 'up' : (ev.trend < -0.5 ? 'down' : 'flat');
    var trendTxt = trendCls === 'flat' ? '±0 this week' : (ev.trend > 0 ? '▲ ' : '▼ ') + Math.abs(Math.round(ev.trend)) + ' this week';
    $body.append($('<div class="habit-top">')
      .append($('<h3 class="habit-name">').text(h.name).attr('title', h.name))
      .append($('<span class="badge-type">').addClass(h.type).text(h.type === 'positive' ? 'Build' : 'Quit'))
      .append($('<span class="trend">').addClass(trendCls).text(trendTxt)));

    $body.append($('<div class="habit-goal">').text(goalText(h) + ' · ')
      .append($('<span class="level">').text((h.type === 'positive' ? '' : 'Restraint: ') + levelOf(ev.score))));

    // Progress in current window
    var pct, label, over = false;
    if (h.type === 'positive') {
      pct = Math.min(100, ev.windowTotal / h.count * 100);
      label = ev.windowTotal + ' / ' + h.count + ' · ' + WINDOW_LABEL[h.period];
    } else {
      over = ev.windowTotal > h.count;
      pct = h.count === 0 ? (ev.windowTotal > 0 ? 100 : 0) : Math.min(100, ev.windowTotal / h.count * 100);
      label = h.count === 0
        ? ev.windowTotal + ' ' + (ev.windowTotal === 1 ? 'slip' : 'slips') + ' · ' + WINDOW_LABEL[h.period]
        : ev.windowTotal + ' of ' + h.count + ' allowed · ' + WINDOW_LABEL[h.period];
    }
    $body.append($('<div class="progress-line">')
      .append($('<div class="progress-track">').append(
        $('<div class="progress-fill">').toggleClass('over', over).css('width', pct + '%')))
      .append($('<span class="progress-text">').text(label)));

    // Last N days strip
    var $days = $('<div class="days">').attr('aria-label', 'Last ' + STRIP_DAYS + ' days');
    var today = startOfDay(new Date());
    var created = startOfDay(h.createdAt);
    for (var i = STRIP_DAYS - 1; i >= 0; i--) {
      var d = addDays(today, -i);
      var n = ev.counts[keyOf(d)] || 0;
      var $d = $('<span class="day">');
      var before = d < created;
      if (h.type === 'positive') {
        var dailyTarget = h.period === 'day' ? h.count : 1;
        if (n >= dailyTarget) $d.addClass('hit');
        else if (n > 0) $d.addClass('partial');
      } else if (n > 0) {
        $d.addClass('slip');
      } else if (!before && i > 0) {
        $d.addClass('partial');
      }
      if (before) $d.css('opacity', .45);
      if (i === 0) $d.addClass('today');
      $d.attr('title', d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ': ' + n);
      $days.append($d);
    }
    $body.append($days);

    // Action button
    var $actions = $('<div class="habit-actions">');
    var $btn = $('<button type="button" class="btn-log">').addClass(h.type)
      .attr('aria-label', (h.type === 'positive' ? 'Mark done: ' : 'Log a slip: ') + h.name)
      .html(h.type === 'positive' ? '&#10003;' : '&#10005;');
    var todayN = ev.counts[todayKey()] || 0;
    $actions.append($btn).append($('<span class="btn-log-label">')
      .text(h.type === 'positive' ? (todayN ? todayN + '× today' : 'Done') : (todayN ? todayN + '× today' : 'I slipped')));

    // Menu
    var $menu = $('<div class="dropdown habit-menu">').html(
      '<button class="icon-btn" type="button" data-bs-toggle="dropdown" aria-expanded="false" aria-label="Habit options">&#8943;</button>' +
      '<ul class="dropdown-menu dropdown-menu-end">' +
      '<li><button class="dropdown-item" data-action="edit" type="button">Edit</button></li>' +
      '<li><button class="dropdown-item" data-action="undo-today" type="button"' + (todayN ? '' : ' disabled') + '>Remove one entry today</button></li>' +
      '<li><hr class="dropdown-divider"></li>' +
      '<li><button class="dropdown-item text-danger" data-action="delete" type="button">Delete</button></li>' +
      '</ul>');

    $card.append($ring, $body, $actions, $menu);
    return { el: $card, ev: ev };
  }

  function render() {
    renderedDay = todayKey();
    $('#todayLabel').text(new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }));

    var $list = $('#habitList').empty();
    var all = state.habits;
    var sum = 0, onTrack = 0, loggedToday = 0;

    $.each(all, function (_, h) {
      var r = renderHabit(h);
      sum += r.ev.score;
      if (r.ev.onTrack) onTrack++;
      loggedToday += r.ev.counts[todayKey()] || 0;
      if (filter === 'all' || filter === h.type) $list.append(r.el);
    });

    var avg = all.length ? Math.round(sum / all.length) : 0;
    $('#summary').html('').append(
      stat(all.length ? avg : '—', 'Avg. score'),
      stat(all.length ? onTrack + '/' + all.length : '—', 'On track'),
      stat(loggedToday, 'Logged today')
    ).toggle(all.length > 0);

    $('.filters').toggle(all.length > 0);
    $('#emptyState').toggleClass('d-none', all.length > 0);

    if (all.length && !$list.children().length) {
      $list.append($('<p class="text-body-secondary text-center py-4 mb-0">')
        .text(filter === 'positive' ? 'No habits to build yet.' : 'No habits to quit yet.'));
    }
  }

  function stat(value, label) {
    return $('<div class="stat">')
      .append($('<div class="stat-value">').text(value))
      .append($('<div class="stat-label">').text(label));
  }

  /* ---------- Actions ---------- */
  function findHabit(id) {
    for (var i = 0; i < state.habits.length; i++) if (state.habits[i].id === id) return state.habits[i];
    return null;
  }

  function logEntry(id) {
    var h = findHabit(id);
    if (!h) return;
    var before = Math.round(evaluate(h).score);
    var ts = Date.now();
    h.logs.push(ts);
    save();
    render();
    var after = Math.round(evaluate(h).score);
    $('.habit[data-id="' + id + '"] .btn-log').addClass('pulse');

    var diff = after - before;
    var msg = (h.type === 'positive' ? 'Nice — “' + h.name + '” logged.' : 'Slip logged for “' + h.name + '”.');
    if (diff !== 0) msg += ' Score ' + (diff > 0 ? '+' : '') + diff + '.';
    lastAction = { id: id, ts: ts };
    showToast(msg, true);
  }

  function removeLastToday(id) {
    var h = findHabit(id);
    if (!h) return;
    var tk = todayKey();
    for (var i = h.logs.length - 1; i >= 0; i--) {
      if (keyOf(h.logs[i]) === tk) { h.logs.splice(i, 1); break; }
    }
    save();
    render();
    showToast('Removed one entry from today.', false);
  }

  function undoLast() {
    if (!lastAction) return;
    var h = findHabit(lastAction.id);
    if (h) {
      var idx = h.logs.lastIndexOf(lastAction.ts);
      if (idx > -1) h.logs.splice(idx, 1);
      save();
      render();
    }
    lastAction = null;
    toast.hide();
  }

  function showToast(msg, undoable) {
    $('#toastBody').text(msg);
    $('#toastUndo').toggle(!!undoable);
    toast.show();
  }

  /* ---------- Editor ---------- */
  function renderColorPicker() {
    var $p = $('#colorPicker').empty();
    $.each(COLORS, function (_, c) {
      $p.append($('<button type="button" class="swatch">')
        .css('background', c).attr({ 'data-color': c, 'aria-label': 'Color ' + c })
        .toggleClass('selected', c === editingColor));
    });
  }

  function updateFreqCopy() {
    var neg = $('input[name="habitType"]:checked').val() === 'negative';
    var $count = $('#habitCount');
    $('#freqLabel').text(neg ? 'Limit' : 'Goal');
    $('#freqPrefix').text(neg ? 'At most' : 'At least');
    $count.attr('min', neg ? 0 : 1);
    if (!neg && Number($count.val()) < 1) $count.val(1);
    var n = Math.max(0, parseInt($count.val(), 10) || 0);
    var period = $('#habitPeriod').val();
    $('#freqMid').text(times(n) + ' per');
    $('#freqHint').text(neg
      ? (n === 0 ? 'Any slip lowers your restraint score.' : 'Stay within ' + n + ' ' + times(n) + ' in ' + WINDOW_PHRASE[period] + ' to keep your score rising.')
      : 'Reach ' + n + ' ' + times(n) + ' in ' + WINDOW_PHRASE[period] + ' to keep your score rising.');
  }

  function openEditor(h) {
    var $f = $('#habitForm');
    $f.removeClass('was-validated');
    $('#habitModalTitle').text(h ? 'Edit habit' : 'New habit');
    $('#habitId').val(h ? h.id : '');
    $('#habitName').val(h ? h.name : '');
    $(h && h.type === 'negative' ? '#typeNegative' : '#typePositive').prop('checked', true);
    $('#habitCount').val(h ? h.count : 1);
    $('#habitPeriod').val(h ? h.period : 'day');
    editingColor = h ? h.color : COLORS[state.habits.length % COLORS.length];
    $('#btnDelete').toggleClass('d-none', !h);
    renderColorPicker();
    updateFreqCopy();
    habitModal.show();
  }

  function saveEditor(e) {
    e.preventDefault();
    var name = String($('#habitName').val() || '').trim();
    var $f = $('#habitForm');
    if (!name) { $f.addClass('was-validated'); $('#habitName').trigger('focus'); return; }

    var type = $('input[name="habitType"]:checked').val();
    var count = parseInt($('#habitCount').val(), 10);
    if (isNaN(count)) count = type === 'negative' ? 0 : 1;
    count = Math.max(type === 'negative' ? 0 : 1, Math.min(999, count));
    var data = { name: name.slice(0, 60), type: type, count: count, period: $('#habitPeriod').val(), color: editingColor };

    var id = $('#habitId').val();
    var h = id && findHabit(id);
    if (h) {
      $.extend(h, data);
    } else {
      state.habits.push($.extend({ id: uid(), createdAt: Date.now(), logs: [] }, data));
    }
    save();
    render();
    habitModal.hide();
  }

  function askDelete(id) {
    pendingDeleteId = id;
    habitModal.hide();
    confirmModal.show();
  }

  function doDelete() {
    state.habits = $.grep(state.habits, function (h) { return h.id !== pendingDeleteId; });
    pendingDeleteId = null;
    save();
    render();
    confirmModal.hide();
  }

  /* ---------- Import / Export ---------- */
  function exportData() {
    var blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'habits-' + todayKey() + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function importData(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var data = JSON.parse(reader.result);
        if (!data || !Array.isArray(data.habits)) throw new Error('bad');
        if (state.habits.length && !window.confirm('Replace your current habits with the imported data?')) return;
        state = sanitize(data);
        save();
        render();
        showToast('Imported ' + state.habits.length + ' habit(s).', false);
      } catch (err) {
        showToast('That file does not look like a TapTrial export.', false);
      }
    };
    reader.readAsText(file);
  }

  /* ---------- Init ---------- */
  $(function () {
    habitModal = new bootstrap.Modal('#habitModal');
    helpModal = new bootstrap.Modal('#helpModal');
    confirmModal = new bootstrap.Modal('#confirmModal');
    toast = new bootstrap.Toast('#toast', { delay: 4000 });

    load();
    render();

    $('#btnNew, #btnNewEmpty').on('click', function () { openEditor(null); });
    $('#btnHelp').on('click', function () { helpModal.show(); });
    $('#habitForm').on('submit', saveEditor);
    $('#habitModal').on('shown.bs.modal', function () { $('#habitName').trigger('focus'); });
    $('input[name="habitType"], #habitPeriod').on('change', updateFreqCopy);
    $('#habitCount').on('input', updateFreqCopy);
    $('#colorPicker').on('click', '.swatch', function () {
      editingColor = $(this).data('color');
      renderColorPicker();
    });
    $('#btnDelete').on('click', function () { askDelete($('#habitId').val()); });
    $('#btnConfirmDelete').on('click', doDelete);
    $('#toastUndo').on('click', undoLast);

    $('.filters').on('click', '.filter', function () {
      filter = $(this).data('filter');
      $('.filter').removeClass('active');
      $(this).addClass('active');
      render();
    });

    $('#habitList')
      .on('click', '.btn-log', function () { logEntry($(this).closest('.habit').data('id') + ''); })
      .on('click', '[data-action]', function () {
        var id = $(this).closest('.habit').data('id') + '';
        var action = $(this).data('action');
        if (action === 'edit') openEditor(findHabit(id));
        else if (action === 'undo-today') removeLastToday(id);
        else if (action === 'delete') askDelete(id);
      })
      .on('animationend', '.btn-log', function () { $(this).removeClass('pulse'); });

    $('#btnExport').on('click', exportData);
    $('#importFile').on('change', function () {
      if (this.files && this.files[0]) importData(this.files[0]);
      this.value = '';
    });

    // Re-evaluate when the day rolls over or the tab regains focus.
    setInterval(function () { if (todayKey() !== renderedDay) render(); }, 60 * 1000);
    $(document).on('visibilitychange', function () {
      if (!document.hidden && todayKey() !== renderedDay) render();
    });
  });
})(jQuery);
