/**
 * Ma Sói Saigonesee – backend (Google Apps Script)
 *
 * Gắn vào Google Sheet "Ma Sói Saigonesee – Dữ liệu phòng chơi"
 * (Tiện ích mở rộng → Apps Script), rồi Deploy → New deployment → Web app:
 *   Execute as: Me · Who has access: Anyone
 *
 * Trang web gọi POST với body JSON (Content-Type: text/plain để tránh CORS preflight).
 * Mỗi người chơi chỉ nhận được vai của chính mình; toàn bộ vai chỉ trả về
 * cho máy quản trò có adminToken.
 */

var ROOM_TTL_HOURS = 12;          // phòng không hoạt động quá 12 giờ thì PIN được dùng lại
var MAX_PLAYERS = 80;
var CACHE_SECONDS = 21600;        // 6 giờ (tối đa của CacheService)

function doGet() {
  return json_({ ok: true, app: 'masoi', time: new Date().toISOString() });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'BAD_JSON' });
  }
  try {
    var action = String(req.action || '');
    var handler = ACTIONS[action];
    if (!handler) return json_({ ok: false, error: 'UNKNOWN_ACTION' });
    return json_(handler(req));
  } catch (err) {
    var code = String(err && err.message || err);
    if (/^[A-Z_]+$/.test(code)) return json_({ ok: false, error: code });
    console.error(err);
    return json_({ ok: false, error: 'SERVER_ERROR' });
  }
}

/* ---------------- actions ---------------- */

var ACTIONS = {
  create: function (req) {
    var pin = cleanPin_(req.pin);
    return withLock_(function () {
      var existing = loadRoom_(pin);
      if (existing && existing.status !== 'ended' && !isStale_(existing)) throw new Error('PIN_TAKEN');
      var now = Date.now();
      var room = {
        pin: pin,
        adminToken: Utilities.getUuid(),
        status: 'lobby',
        round: 0,
        created: now,
        updated: now,
        version: 1,
        players: [],
        deck: {},
        night: 1,
        checks: {},
        notes: {},
        flags: {}
      };
      saveRoom_(room, existing ? existing._row : null);
      log_(pin, 'Tạo phòng');
      return { ok: true, adminToken: room.adminToken, room: adminView_(room) };
    });
  },

  join: function (req) {
    var pin = cleanPin_(req.pin);
    var name = cleanName_(req.name);
    return withLock_(function () {
      var room = mustRoom_(pin, true);
      // vào lại bằng token cũ
      if (req.token) {
        var me = findByToken_(room, req.token);
        if (me) return { ok: true, playerId: me.id, token: me.token, me: playerView_(room, me) };
      }
      if (room.status !== 'lobby') throw new Error('ALREADY_STARTED');
      if (room.players.length >= MAX_PLAYERS) throw new Error('ROOM_FULL');
      var lower = name.toLowerCase();
      for (var i = 0; i < room.players.length; i++) {
        if (room.players[i].name.toLowerCase() === lower) throw new Error('NAME_TAKEN');
      }
      var p = { id: 'p' + Utilities.getUuid().slice(0, 8), token: Utilities.getUuid(), name: name, joined: Date.now(), seat: null, role: null, alive: true };
      room.players.push(p);
      touch_(room);
      saveRoom_(room, room._row);
      return { ok: true, playerId: p.id, token: p.token, me: playerView_(room, p) };
    });
  },

  me: function (req) {
    var room = mustRoom_(cleanPin_(req.pin), true);
    var me = findByToken_(room, req.token);
    if (!me) throw new Error('NOT_IN_ROOM');
    return { ok: true, me: playerView_(room, me) };
  },

  leave: function (req) {
    var pin = cleanPin_(req.pin);
    return withLock_(function () {
      var room = mustRoom_(pin, true);
      var me = findByToken_(room, req.token);
      if (me && room.status === 'lobby') {
        room.players = room.players.filter(function (p) { return p.id !== me.id; });
        touch_(room);
        saveRoom_(room, room._row);
      }
      return { ok: true };
    });
  },

  admin: function (req) {
    var room = mustAdmin_(req, true);
    return { ok: true, room: adminView_(room) };
  },

  kick: function (req) {
    return adminWrite_(req, function (room) {
      room.players = room.players.filter(function (p) { return p.id !== req.playerId; });
    });
  },

  deal: function (req) {
    return adminWrite_(req, function (room) {
      var roles = Array.isArray(req.roles) ? req.roles.map(String) : [];
      var n = room.players.length;
      if (n < 3) throw new Error('TOO_FEW_PLAYERS');
      if (roles.length !== n) throw new Error('ROLE_COUNT_MISMATCH');
      roles.forEach(function (r) { if (!/^[a-z-]{2,30}$/.test(r)) throw new Error('BAD_ROLE'); });
      shuffle_(roles);
      var seats = [];
      for (var s = 1; s <= n; s++) seats.push(s);
      shuffle_(seats);
      room.players.forEach(function (p, i) {
        p.role = roles[i];
        p.seat = seats[i];
        p.alive = true;
      });
      room.status = 'playing';
      room.round = (room.round || 0) + 1;
      room.deck = req.deck && typeof req.deck === 'object' ? req.deck : {};
      room.night = 1;
      room.checks = {};
      room.notes = {};
      room.flags = {};
      room.wolf = null;
      room.day = null;
      room.timer = null;
      room._syncPlayers = true;
      log_(room.pin, 'Chia bài ván ' + room.round + ' (' + n + ' người)');
    });
  },

  setAlive: function (req) {
    return adminWrite_(req, function (room) {
      var p = room.players.filter(function (x) { return x.id === req.playerId; })[0];
      if (!p) throw new Error('NO_PLAYER');
      p.alive = !!req.alive;
      room._syncPlayers = true;
      log_(room.pin, (p.alive ? 'Hồi sinh: ' : 'Loại: ') + p.name);
    });
  },

  // dữ liệu riêng của quản trò: checklist, ghi chú, trạng thái vai
  save: function (req) {
    return adminWrite_(req, function (room) {
      if (req.night != null) room.night = Math.max(1, Math.min(99, parseInt(req.night, 10) || 1));
      if (req.checks && typeof req.checks === 'object') room.checks = req.checks;
      if (req.notes && typeof req.notes === 'object') room.notes = req.notes;
      if (req.flags && typeof req.flags === 'object') room.flags = req.flags;
      if (JSON.stringify(room).length > 90000) throw new Error('TOO_MUCH_DATA');
    });
  },

  // ---- lượt Sói: mở/đóng (quản trò) và bỏ phiếu (Sói) ----
  wolfOpen: function (req) {
    return adminWrite_(req, function (room) {
      if (room.status !== 'playing') throw new Error('NOT_PLAYING');
      var rule = ['half', 'two3', 'all'].indexOf(req.rule) >= 0 ? req.rule : 'half';
      if (req.open) {
        cache_().remove('wolf_' + room.pin);
        room.wolf = { open: true, night: room.night || 1, rule: rule, votes: {} };
      } else {
        var w = room.wolf || { rule: rule, night: room.night || 1 };
        w.votes = wolfVotes_(room);
        w.open = false;
        w.rule = rule;
        room.wolf = w;
        var t = wolfTally_(room);
        log_(room.pin, 'Lượt Sói đêm ' + w.night + ': ' + (t.success ? 'cắn ' + t.leaderName : 'không thống nhất'));
      }
    });
  },

  wolfVote: function (req) {
    var pin = cleanPin_(req.pin);
    return withLock_(function () {
      var room = mustRoom_(pin, true);
      var me = findByToken_(room, req.token);
      if (!me) throw new Error('NOT_IN_ROOM');
      if (room.status !== 'playing' || !room.wolf || !room.wolf.open) throw new Error('WOLF_CLOSED');
      if (!me.alive || !isPack_(room, me)) throw new Error('NOT_WOLF');
      var target = req.target ? String(req.target) : '';
      if (target) {
        var tp = room.players.filter(function (p) { return p.id === target; })[0];
        if (!tp || !tp.alive || isPack_(room, tp)) throw new Error('BAD_TARGET');
      }
      var msg = ['ok', 'unsure', 'change', ''].indexOf(req.msg) >= 0 ? req.msg : '';
      var votes = wolfVotes_(room);
      votes[me.id] = { t: target, m: msg };
      // phiếu chỉ lưu trong bộ nhớ đệm cho nhanh; khi quản trò đóng lượt thì ghi vào Sheet
      cache_().put('wolf_' + room.pin, JSON.stringify(votes), CACHE_SECONDS);
      return { ok: true, me: playerView_(room, me) };
    });
  },

  // ---- bỏ phiếu ban ngày ----
  dayOpen: function (req) {
    return adminWrite_(req, function (room) {
      if (room.status !== 'playing') throw new Error('NOT_PLAYING');
      if (req.open) {
        cache_().remove('day_' + room.pin);
        room.day = { open: true, night: room.night || 1, votes: {} };
      } else {
        var d = room.day || { night: room.night || 1 };
        d.votes = dayVotes_(room);
        d.open = false;
        room.day = d;
        var t = dayTally_(room);
        log_(room.pin, 'Bỏ phiếu ngày ' + d.night + ': ' + (t.success ? 'treo ' + t.leaderName : 'không ai bị treo'));
      }
    });
  },

  dayVote: function (req) {
    var pin = cleanPin_(req.pin);
    return withLock_(function () {
      var room = mustRoom_(pin, true);
      var me = findByToken_(room, req.token);
      if (!me) throw new Error('NOT_IN_ROOM');
      if (room.status !== 'playing' || !room.day || !room.day.open) throw new Error('VOTE_CLOSED');
      if (!me.alive) throw new Error('DEAD_NO_VOTE');
      var target = req.target ? String(req.target) : '';
      if (me.role === 'nguoi-yeu-hoa-binh' && target) throw new Error('PACIFIST');
      if (me.role === 'thang-ngoc' && !target) throw new Error('IDIOT');
      if (target) {
        var tp = room.players.filter(function (p) { return p.id === target; })[0];
        if (!tp || !tp.alive || tp.id === me.id) throw new Error('BAD_TARGET');
      }
      var votes = dayVotes_(room);
      votes[me.id] = target || 'skip';
      cache_().put('day_' + room.pin, JSON.stringify(votes), CACHE_SECONDS);
      return { ok: true, me: playerView_(room, me) };
    });
  },

  // ---- đồng hồ thảo luận (hiện trên máy mọi người) ----
  timer: function (req) {
    return adminWrite_(req, function (room) {
      var now = Date.now();
      var secs = Math.max(10, Math.min(1800, parseInt(req.secs, 10) || 60));
      var t = room.timer;
      var cmd = String(req.cmd || '');
      if (cmd === 'start') room.timer = { end: now + secs * 1000, paused: false, left: 0, total: secs * 1000 };
      else if (cmd === 'stop') room.timer = null;
      else if (!t) throw new Error('NO_TIMER');
      else if (cmd === 'pause' && !t.paused) { t.left = Math.max(0, t.end - now); t.paused = true; }
      else if (cmd === 'resume' && t.paused) { t.end = now + t.left; t.paused = false; }
      else if (cmd === 'add') { if (t.paused) t.left += secs * 1000; else t.end = Math.max(t.end, now) + secs * 1000; t.total += secs * 1000; }
    });
  },

  newGame: function (req) {
    return adminWrite_(req, function (room) {
      room.status = 'lobby';
      room.players.forEach(function (p) { p.role = null; p.seat = null; p.alive = true; });
      room.checks = {}; room.notes = {}; room.flags = {}; room.night = 1; room.wolf = null; room.day = null; room.timer = null;
      room._syncPlayers = true;
    });
  },

  end: function (req) {
    return adminWrite_(req, function (room) {
      room.status = 'ended';
      log_(room.pin, 'Đóng phòng');
    });
  }
};

/* ---------------- views ---------------- */

function playerView_(room, me) {
  var view = {
    pin: room.pin,
    status: room.status,
    round: room.round,
    version: room.version,
    id: me.id,
    name: me.name,
    count: room.players.length,
    players: room.players.map(function (p) { return { name: p.name, seat: p.seat, alive: p.alive }; })
  };
  if (room.status === 'playing') {
    view.role = me.role;
    view.seat = me.seat;
    view.alive = me.alive;
    if (room.wolf && room.wolf.open && me.alive && isPack_(room, me)) view.wolf = wolfView_(room, me);
    if (room.day && room.day.open) view.day = dayView_(room, me);
    view.timer = timerView_(room);
  }
  return view;
}

var PACK = ['soi', 'soi-con', 'soi-tuyet', 'soi-an-chay', 'soi-co-don', 'nanh-soi', 'soi-pha-che'];
function isPack_(room, p) {
  if (PACK.indexOf(p.role) >= 0) return true;
  // Kẻ Bị Nguyền Rủa đã hóa Sói (quản trò tick ở tab Ván)
  return p.role === 'ke-bi-nguyen-rua' && !!(room.flags && room.flags[p.id] && room.flags[p.id].f0);
}
function wolfVotes_(room) {
  if (room.wolf && !room.wolf.open) return room.wolf.votes || {};
  var hit = cache_().get('wolf_' + room.pin);
  return hit ? JSON.parse(hit) : {};
}
function wolfTally_(room) {
  var pack = room.players.filter(function (p) { return p.alive && isPack_(room, p); });
  var votes = wolfVotes_(room);
  var counts = {};
  pack.forEach(function (p) { var v = votes[p.id]; if (v && v.t) counts[v.t] = (counts[v.t] || 0) + 1; });
  var n = pack.length;
  var rule = (room.wolf && room.wolf.rule) || 'half';
  var need = rule === 'all' ? n : rule === 'two3' ? Math.ceil(n * 2 / 3) : Math.floor(n / 2) + 1;
  var leader = '', top = 0, tie = false;
  Object.keys(counts).forEach(function (k) { if (counts[k] > top) { top = counts[k]; leader = k; tie = false; } else if (counts[k] === top) tie = true; });
  var lp = room.players.filter(function (p) { return p.id === leader; })[0];
  return { pack: n, need: need, counts: counts, leader: leader, leaderName: lp ? lp.name : '', top: top, success: !!leader && !tie && top >= need && n > 0 };
}
function wolfView_(room, me) {
  var votes = wolfVotes_(room);
  var t = wolfTally_(room);
  return {
    open: true, night: room.wolf.night, rule: room.wolf.rule, need: t.need, pack: t.pack, success: t.success, leader: t.leader,
    mine: votes[me.id] || null,
    targets: room.players.filter(function (p) { return p.alive && !isPack_(room, p); })
      .map(function (p) { return { id: p.id, name: p.name, seat: p.seat, votes: t.counts[p.id] || 0 }; })
      .sort(function (a, b) { return a.seat - b.seat; }),
    wolves: room.players.filter(function (p) { return p.alive && isPack_(room, p); })
      .map(function (p) { var v = votes[p.id] || {}; return { name: p.name, seat: p.seat, t: v.t || '', m: v.m || '' }; })
  };
}

function timerView_(room) {
  var t = room.timer;
  if (!t) return null;
  var remaining = t.paused ? t.left : Math.max(0, t.end - Date.now());
  return { running: !t.paused && remaining > 0, paused: !!t.paused, remaining: remaining, total: t.total };
}
function dayVotes_(room) {
  if (room.day && !room.day.open) return room.day.votes || {};
  var hit = cache_().get('day_' + room.pin);
  return hit ? JSON.parse(hit) : {};
}
// quá bán số người còn sống; Thị Trưởng tính 2 phiếu
function dayTally_(room) {
  var alive = room.players.filter(function (p) { return p.alive; });
  var votes = dayVotes_(room);
  var counts = {}, voted = 0, skip = 0;
  alive.forEach(function (p) {
    var v = votes[p.id]; if (!v) return;
    voted++;
    var w = p.role === 'thi-truong' ? 2 : 1;
    if (v === 'skip') skip += w; else counts[v] = (counts[v] || 0) + w;
  });
  var need = Math.floor(alive.length / 2) + 1;
  var leader = '', top = 0;
  Object.keys(counts).forEach(function (k) { if (counts[k] > top) { top = counts[k]; leader = k; } });
  var lp = room.players.filter(function (p) { return p.id === leader; })[0];
  return { alive: alive.length, voted: voted, need: need, counts: counts, skip: skip, leader: leader, leaderName: lp ? lp.name : '', top: top, success: !!leader && top >= need };
}
function dayView_(room, me) {
  var votes = dayVotes_(room);
  var t = dayTally_(room);
  var nameOf = {}; room.players.forEach(function (p) { nameOf[p.id] = p.name; });
  return {
    open: true, night: room.day.night, need: t.need, alive: t.alive, voted: t.voted, skip: t.skip, success: t.success, leader: t.leader,
    canVote: !!me.alive, mine: votes[me.id] || '',
    lockSkip: me.role === 'thang-ngoc', lockNames: me.role === 'nguoi-yeu-hoa-binh',
    targets: room.players.filter(function (p) { return p.alive; }).map(function (p) {
      return { id: p.id, name: p.name, seat: p.seat, votes: t.counts[p.id] || 0,
        by: room.players.filter(function (q) { return q.alive && votes[q.id] === p.id; }).map(function (q) { return q.name; }) };
    }).sort(function (a, b) { return a.seat - b.seat; })
  };
}

function adminView_(room) {
  var copy = JSON.parse(JSON.stringify(room));
  if (copy.wolf) { copy.wolf.votes = wolfVotes_(room); copy.wolf.tally = wolfTally_(room); }
  if (copy.day) { copy.day.votes = dayVotes_(room); copy.day.tally = dayTally_(room); }
  copy.timerView = timerView_(room);
  delete copy._row;
  delete copy._syncPlayers;
  copy.players.forEach(function (p) { delete p.token; });
  return copy;
}

/* ---------------- storage ---------------- */

function sheet_(name) {
  return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
}

function cache_() { return CacheService.getScriptCache(); }

function loadRoom_(pin, preferCache) {
  if (preferCache) {
    var hit = cache_().get('room_' + pin);
    if (hit) return JSON.parse(hit);
  }
  var sh = sheet_('Rooms');
  var last = sh.getLastRow();
  if (last < 2) return null;
  var pins = sh.getRange(2, 1, last - 1, 1).getDisplayValues();
  for (var i = pins.length - 1; i >= 0; i--) {
    if (pins[i][0] === pin) {
      var row = i + 2;
      var raw = sh.getRange(row, 7).getValue();
      if (!raw) return null;
      var room = JSON.parse(raw);
      room._row = row;
      cache_().put('room_' + pin, JSON.stringify(room), CACHE_SECONDS);
      return room;
    }
  }
  return null;
}

function saveRoom_(room, row) {
  var sh = sheet_('Rooms');
  var sync = room._syncPlayers;
  delete room._syncPlayers;
  var data = JSON.parse(JSON.stringify(room));
  delete data._row;
  var values = [["'" + room.pin, room.status, room.players.length, new Date(room.created), new Date(room.updated), room.adminToken, JSON.stringify(data)]];
  if (!row) {
    row = sh.getLastRow() + 1;
  }
  sh.getRange(row, 1, 1, 7).setValues(values);
  room._row = row;
  cache_().put('room_' + room.pin, JSON.stringify(room), CACHE_SECONDS);
  if (sync) syncPlayers_(room);
}

// bảng Players chỉ để anh xem trong Sheet; app không đọc lại từ đây
function syncPlayers_(room) {
  var sh = sheet_('Players');
  var last = sh.getLastRow();
  if (last >= 2) {
    var pins = sh.getRange(2, 1, last - 1, 1).getDisplayValues();
    for (var i = pins.length - 1; i >= 0; i--) {
      if (pins[i][0] === room.pin) sh.deleteRow(i + 2);
    }
  }
  if (room.status !== 'playing') return;
  var rows = room.players.slice().sort(function (a, b) { return (a.seat || 0) - (b.seat || 0); }).map(function (p) {
    return ["'" + room.pin, p.seat, p.name, p.role, '', p.alive ? 'Có' : 'Không', new Date(p.joined)];
  });
  if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, 7).setValues(rows);
}

function log_(pin, text) {
  try { sheet_('Log').appendRow([new Date(), "'" + pin, text]); } catch (e) {}
}

/* ---------------- helpers ---------------- */

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('BUSY');
  try { return fn(); } finally { lock.releaseLock(); }
}

function adminWrite_(req, mutate) {
  var pin = cleanPin_(req.pin);
  return withLock_(function () {
    var room = loadRoom_(pin, true);
    if (!room || room.status === 'ended') throw new Error('NO_ROOM');
    if (!req.adminToken || req.adminToken !== room.adminToken) throw new Error('NOT_ADMIN');
    mutate(room);
    touch_(room);
    saveRoom_(room, room._row || null);
    return { ok: true, room: adminView_(room) };
  });
}

function mustRoom_(pin, preferCache) {
  var room = loadRoom_(pin, preferCache);
  if (!room || room.status === 'ended' || isStale_(room)) throw new Error('NO_ROOM');
  return room;
}

function mustAdmin_(req, preferCache) {
  var room = mustRoom_(cleanPin_(req.pin), preferCache);
  if (!req.adminToken || req.adminToken !== room.adminToken) throw new Error('NOT_ADMIN');
  return room;
}

function findByToken_(room, token) {
  if (!token) return null;
  for (var i = 0; i < room.players.length; i++) if (room.players[i].token === token) return room.players[i];
  return null;
}

function touch_(room) { room.updated = Date.now(); room.version = (room.version || 0) + 1; }

function isStale_(room) { return Date.now() - room.updated > ROOM_TTL_HOURS * 3600 * 1000; }

function cleanPin_(v) {
  var pin = String(v == null ? '' : v).trim();
  if (!/^\d{4,6}$/.test(pin)) throw new Error('BAD_PIN');
  return pin;
}

function cleanName_(v) {
  var name = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > 24) throw new Error('BAD_NAME');
  return name;
}

function shuffle_(a) {
  for (var i = a.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
