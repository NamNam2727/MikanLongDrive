// game.js - ミカンのゴルフ
// 和室の床の間の鏡餅の上のミカンを打ち出し、家具を避けながら3打で
// 部屋の向こうまで運ぶ室内3Dゲーム。溜めすぎるとミカンが破裂する。
(function () {
  'use strict';

  // --- 上部GRAVITY UIとの被り回避 ---
  function topExclusionHeight() {
    return window.innerHeight >= 812 ? 98 : 74;
  }
  function adjustLayout() {
    document.documentElement.style.setProperty(
      '--exclusion-height', topExclusionHeight() + 'px');
  }
  window.addEventListener('resize', adjustLayout);
  adjustLayout();

  // --- ランキング用スコア送信（1プレイ1回、リザルト表示時に送信） ---
  var scoreSent = false;
  function reportScore(score) {
    if (scoreSent) return;
    scoreSent = true;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'gameOver', score: Math.floor(score) }, '*');
    }
  }

  // --- ズーム・スクロール防止 ---
  document.addEventListener('touchstart', function (e) {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });
  var lastTouchEnd = 0;
  document.addEventListener('touchend', function (e) {
    var now = Date.now();
    if (now - lastTouchEnd <= 300) e.preventDefault();
    lastTouchEnd = now;
  }, { passive: false });
  document.addEventListener('gesturestart', function (e) { e.preventDefault(); });

  // ================= 定数（Museが決めた既定値） =================
  var BALLS_PER_GAME = 3;          // 3打勝負
  var DANGER_START = 82;           // パワーメーターの危険ゾーン開始（傷むほど手前に広がる）
  var BURST_MIN = 91, BURST_MAX = 98; // 破裂するパワーはこの範囲で毎球ランダム（正確な値は非表示）
  var CHARGE_SECONDS = 2.4;        // 0→100まで溜まる時間
  // 向きは360度どこへでも打てる（aimDegは-180〜180で循環）
  var ELEV_MIN = 4, ELEV_MAX = 62; // 射角の範囲（上下スライドで変更）
  var GRAVITY = 9.8;
  var DRAG_K = 0.0012;             // 空気抵抗（室内なので小さい）
  var MIKAN_R = 0.31;              // ミカンの半径(m)。部屋に対して小さめ

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smoothstep(a, b, x) {
    var t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function rand(a, b) { return a + Math.random() * (b - a); }

  // ================= サウンド（WebAudio合成） =================
  var Sound = {
    ctx: null, master: null, muted: false, chargeOsc: null, chargeGain: null,
    init: function () {
      if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.8;
      this.master.connect(this.ctx.destination);
    },
    tone: function (freq, dur, type, vol, slideTo, delay) {
      if (!this.ctx || this.muted || !isFinite(freq)) return;
      var t0 = this.ctx.currentTime + (delay || 0);
      var o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(freq, t0);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
      g.gain.setValueAtTime(vol || 0.15, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
      o.connect(g); g.connect(this.master);
      o.start(t0); o.stop(t0 + dur + 0.05);
    },
    noise: function (dur, vol, filterFreq, slideTo, delay, type) {
      if (!this.ctx || this.muted || !isFinite(dur) || dur <= 0) return;
      var t0 = this.ctx.currentTime + (delay || 0);
      var len = Math.max(1, Math.floor(this.ctx.sampleRate * dur));
      var buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      var d = buf.getChannelData(0);
      for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      var src = this.ctx.createBufferSource(); src.buffer = buf;
      var f = this.ctx.createBiquadFilter();
      f.type = type || 'lowpass';
      f.frequency.setValueAtTime(filterFreq || 1000, t0);
      if (slideTo) f.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), t0 + dur);
      var g = this.ctx.createGain();
      g.gain.setValueAtTime(vol || 0.2, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
      src.connect(f); f.connect(g); g.connect(this.master);
      src.start(t0);
    },
    chargeStart: function () {
      if (!this.ctx || this.muted) return;
      this.chargeStop();
      this.chargeOsc = this.ctx.createOscillator();
      this.chargeGain = this.ctx.createGain();
      this.chargeOsc.type = 'triangle';
      this.chargeOsc.frequency.value = 160;
      this.chargeGain.gain.value = 0.045;
      this.chargeOsc.connect(this.chargeGain);
      this.chargeGain.connect(this.master);
      this.chargeOsc.start();
    },
    chargeUpdate: function (power, dangerStart) {
      if (!this.chargeOsc) return;
      var danger = dangerStart || DANGER_START;
      var f = 160 + power * 5.5;
      if (power >= danger) f += Math.sin(performance.now() * 0.05) * 30;
      if (isFinite(f)) this.chargeOsc.frequency.value = f;
      this.chargeGain.gain.value = power >= danger ? 0.075 : 0.045;
    },
    chargeStop: function () {
      if (this.chargeOsc) {
        try { this.chargeOsc.stop(); } catch (e) {}
        this.chargeOsc = null; this.chargeGain = null;
      }
    },
    crackle: function () { this.noise(0.05, 0.12, 2600, 900, 0, 'highpass'); },
    swing: function () { this.noise(0.28, 0.16, 500, 2400, 0, 'bandpass'); },
    hit: function (power) {
      this.tone(150 + power, 0.16, 'square', 0.16, 70);
      this.noise(0.08, 0.18, 3200, 800);
    },
    burst: function () {
      this.noise(0.5, 0.4, 1400, 180);
      this.tone(320, 0.45, 'sine', 0.3, 55);
      for (var i = 0; i < 7; i++) {
        this.tone(rand(500, 1100), 0.09, 'sine', 0.08, 240, 0.12 + i * 0.07);
      }
    },
    thud: function (strength) {
      this.tone(95, 0.14, 'sine', clamp(strength, 0.03, 0.22), 55);
      this.noise(0.07, clamp(strength * 0.7, 0.02, 0.14), 700, 200);
    },
    fanfare: function () {
      var notes = [523, 659, 784, 1047];
      for (var i = 0; i < notes.length; i++) {
        this.tone(notes[i], 0.34, 'triangle', 0.16, null, i * 0.13);
      }
    },
    click: function () { this.tone(660, 0.07, 'triangle', 0.1); }
  };

  // ================= ゲーム本体 =================
  window.startGame = function () {
    var app = document.getElementById('app');
    app.innerHTML =
      '<style>' +
      'html,body{touch-action:manipulation}' +
      '#mld-root{position:fixed;inset:0;overflow:hidden;background:#8fd3f4;' +
      'font-family:"Hiragino Maru Gothic ProN","Hiragino Sans",sans-serif;' +
      'touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}' +
      '#mld-canvas{position:absolute;inset:0}' +
      '#mld-canvas canvas{display:block}' +
      '.mld-hud{position:absolute;left:0;right:0;top:calc(var(--exclusion-height,74px) + 8px);' +
      'display:flex;justify-content:space-between;align-items:flex-start;padding:0 12px;pointer-events:none;z-index:5}' +
      '.mld-chip{background:rgba(20,50,30,.55);color:#fff;border-radius:14px;padding:6px 12px;' +
      'font-size:15px;font-weight:700;line-height:1.35;text-shadow:0 1px 2px rgba(0,0,0,.4)}' +
      '#mld-wind{text-align:center;min-width:104px}' +
      '#mld-wind-arrow{display:inline-block;font-size:22px;line-height:1;color:#ffe082}' +
      '#mld-mute{pointer-events:auto;border:0;cursor:pointer;font-size:18px;padding:8px 12px}' +
      '#mld-live{position:absolute;left:0;right:0;top:calc(var(--exclusion-height,74px) + 102px);' +
      'text-align:center;font-size:44px;font-weight:900;color:#fff;pointer-events:none;z-index:5;' +
      'text-shadow:0 3px 0 rgba(230,110,0,.9),0 5px 14px rgba(0,0,0,.35);opacity:0;transition:opacity .2s}' +
      '#mld-msg{position:absolute;left:0;right:0;top:38%;text-align:center;font-size:34px;font-weight:900;' +
      'color:#fff;pointer-events:none;z-index:6;text-shadow:0 3px 0 rgba(200,60,0,.9),0 6px 18px rgba(0,0,0,.4);opacity:0}' +
      '#mld-bottom{position:absolute;left:0;right:0;bottom:0;padding:10px 14px calc(14px + env(safe-area-inset-bottom));z-index:5;pointer-events:none}' +
      '#mld-hint{text-align:center;color:#fff;font-size:15px;font-weight:700;margin-bottom:8px;' +
      'text-shadow:0 1px 4px rgba(0,0,0,.55)}' +
      '#mld-meter-wrap{position:relative;height:30px;border-radius:15px;background:rgba(0,0,0,.45);' +
      'border:2px solid rgba(255,255,255,.85);overflow:hidden}' +
      '#mld-meter-danger{position:absolute;top:0;bottom:0;right:0;' +
      'background:repeating-linear-gradient(45deg,rgba(255,40,30,.75) 0 10px,rgba(160,0,0,.75) 10px 20px)}' +
      '#mld-meter-fill{position:absolute;left:0;top:0;bottom:0;width:0%;border-radius:13px;' +
      'background:linear-gradient(90deg,#7ed957,#ffd93d 62%,#ff8c1a 82%,#ff2d20)}' +
      '#mld-meter-num{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;' +
      'color:#fff;font-size:17px;font-weight:900;text-shadow:0 1px 3px rgba(0,0,0,.7)}' +
      '#mld-controls{display:flex;justify-content:space-between;align-items:flex-end;margin-top:10px}' +
      '#mld-aim-label{color:#fff;font-size:14px;font-weight:700;text-shadow:0 1px 4px rgba(0,0,0,.55);padding-bottom:14px}' +
      '#mld-hit-btn{width:104px;height:104px;border-radius:50%;border:4px solid #fff;cursor:pointer;' +
      'background:radial-gradient(circle at 35% 30%,#ffb347,#ff7b00 70%);color:#fff;font-size:24px;font-weight:900;' +
      'box-shadow:0 6px 18px rgba(0,0,0,.35);touch-action:none;pointer-events:auto}' +
      '#mld-hit-btn:active{transform:scale(.96)}' +
      '#mld-hit-btn:disabled{opacity:.45}' +
      '.mld-overlay{position:absolute;inset:0;z-index:10;display:flex;align-items:center;justify-content:center;' +
      'padding:calc(var(--exclusion-height,74px) + 10px) 18px 18px;box-sizing:border-box}' +
      '.mld-card{background:rgba(255,251,240,.96);border-radius:24px;padding:22px 22px 18px;max-width:420px;width:100%;' +
      'box-shadow:0 14px 44px rgba(0,0,0,.35);text-align:center;color:#4a2f14;box-sizing:border-box}' +
      '.mld-title{font-size:34px;font-weight:900;line-height:1.25;color:#e86a00;margin:0 0 4px}' +
      '.mld-sub{font-size:15px;font-weight:700;color:#7a5a33;margin-bottom:14px}' +
      '.mld-howto{text-align:left;font-size:15px;line-height:1.75;font-weight:600;margin:0 auto 16px;max-width:330px}' +
      '.mld-big-btn{display:block;width:100%;padding:16px;border:0;border-radius:16px;cursor:pointer;' +
      'background:linear-gradient(180deg,#ff9a1f,#f56a00);color:#fff;font-size:21px;font-weight:900;' +
      'box-shadow:0 5px 0 #b34a00;margin-top:10px}' +
      '.mld-big-btn:active{transform:translateY(3px);box-shadow:0 2px 0 #b34a00}' +
      '.mld-sub-btn{background:#fff;color:#e86a00;border:3px solid #ffb066;box-shadow:0 5px 0 #e8c39a}' +
      '.mld-result-num{font-size:52px;font-weight:900;color:#e86a00;line-height:1.15}' +
      '.mld-result-detail{font-size:16px;font-weight:700;color:#7a5a33;margin:4px 0 8px}' +
      '.mld-score-rows{font-size:18px;font-weight:800;line-height:1.9;margin:8px 0}' +
      '.mld-comment{font-size:17px;font-weight:800;color:#2e7d32;margin:6px 0 4px}' +
      '</style>' +
      '<div id="mld-root">' +
      '<div id="mld-canvas"></div>' +
      '<div class="mld-hud">' +
      '<div class="mld-chip" id="mld-balls">🍊🍊🍊<br>現在地 0m</div>' +
      '<div class="mld-chip" id="mld-wind"><span id="mld-wind-arrow">↑</span> <span id="mld-wind-text">射角 25°</span></div>' +
      '<button class="mld-chip" id="mld-mute">🔊</button>' +
      '</div>' +
      '<div id="mld-live">0m</div>' +
      '<div id="mld-msg"></div>' +
      '<div id="mld-bottom">' +
      '<div id="mld-hint">左右スライドで向き、上下で射角</div>' +
      '<div id="mld-meter-wrap"><div id="mld-meter-danger"></div>' +
      '<div id="mld-meter-fill"></div><div id="mld-meter-num">パワー 0</div></div>' +
      '<div id="mld-controls"><div id="mld-aim-label">◀ 狙い ▶</div>' +
      '<button id="mld-hit-btn">打つ</button></div>' +
      '</div>' +
      '<div class="mld-overlay" id="mld-title-overlay"><div class="mld-card">' +
      '<p class="mld-title">🍊 ミカンの<br>ゴルフ</p>' +
      '<div class="mld-sub">和室の床の間から、家の向こうへ！</div>' +
      '<div class="mld-howto">' +
      '👆 左右スライドで向き、上下で射角<br>' +
      '🔘「打つ」を長押しでパワーを溜めて、離してショット<br>' +
      '⚠️ 赤いゾーンで強く殴りすぎると破裂！<br>' +
      '🏠 部屋を跨いで、鏡餅からなるべく遠くへ！<br>' +
      '🍊 同じミカンを3打で、スタートからなるべく遠くへ！<br>' +
      '💥 打つほど傷んで破裂しやすくなる。破裂したらそこで終了' +
      '</div>' +
      '<button class="mld-big-btn" id="mld-start-btn">スタート</button>' +
      '</div></div>' +
      '<div class="mld-overlay" id="mld-result-overlay" style="display:none"><div class="mld-card" id="mld-result-card"></div></div>' +
      '</div>';

    var $ = function (id) { return document.getElementById(id); };
    var root = $('mld-root'), canvasWrap = $('mld-canvas');
    var ballsEl = $('mld-balls'), windArrowEl = $('mld-wind-arrow'), windTextEl = $('mld-wind-text');
    var liveEl = $('mld-live'), msgEl = $('mld-msg'), hintEl = $('mld-hint');
    var meterFill = $('mld-meter-fill'), meterNum = $('mld-meter-num'), meterDanger = $('mld-meter-danger');
    var hitBtn = $('mld-hit-btn'), aimLabel = $('mld-aim-label');
    var bottomEl = $('mld-bottom');
    bottomEl.style.display = 'none';
    meterDanger.style.left = DANGER_START + '%';

    // ---------- Three.js セットアップ ----------
    var renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    canvasWrap.appendChild(renderer.domElement);

    var scene = new THREE.Scene();
    scene.background = new THREE.Color(0xe8dcc4);

    var camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 900);
    camera.position.set(0, 5.4, -13);

    var hemi = new THREE.HemisphereLight(0xfff2d8, 0x8a7a55, 1.0);
    scene.add(hemi);
    var sun = new THREE.DirectionalLight(0xffe8c0, 0.55);
    sun.position.set(-18, 30, 10);
    scene.add(sun);

    window.addEventListener('resize', function () {
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(window.innerWidth, window.innerHeight);
    });

    // ---------- 家（室内コース） ----------
    // 食べ物の視点で見る、巨大な家。和室・洋室・キッチンなどを跨いで進む。
    // 間取り：西側 x[-9,3]／東側 x[3,15]、北から 和室・リビング / キッチン・ダイニング / 寝室・書斎
    var ROOM = { minX: -9, maxX: 15, minZ: -6, maxZ: 49, ceiling: 10 };
    var obstacles = []; // {minX,maxX,minY,maxY,minZ,maxZ,name,mesh,onHit,disabled}
    var fadeMeshes = []; // 当たり判定はないが視線を塞いだら透かす物（掛け軸など）
    var hangingLights = []; // 揺れる吊り下げ照明
    var looseMikans = []; // 崩れるちゃぶ台のミカン
    var terrain = null;
    function groundHeight(x, z) { return 0; } // 床は平ら
    function distFromStart(p) { return Math.hypot(p.x, p.z); } // 鏡餅（原点）からの直線距離
    function supportHeight(x, z, y) {
      var h = 0;
      for (var i = 0; i < obstacles.length; i++) {
        var o = obstacles[i];
        if (o.disabled || o.noSupport) continue; // 壁・鴨居・障子の上には乗らない
        if (x >= o.minX && x <= o.maxX && z >= o.minZ && z <= o.maxZ &&
            o.maxY <= y + 0.55 && o.maxY > h) h = o.maxY;
      }
      return h;
    }
    function addObstacle(group, mesh, cx, cy, cz, sx, sy, sz, name) {
      mesh.position.set(cx, cy, cz);
      group.add(mesh);
      obstacles.push({
        minX: cx - sx / 2, maxX: cx + sx / 2,
        minY: cy - sy / 2, maxY: cy + sy / 2,
        minZ: cz - sz / 2, maxZ: cz + sz / 2,
        name: name || '', mesh: mesh
      });
      return mesh;
    }
    function box(w, h, d, color) {
      return new THREE.Mesh(new THREE.BoxGeometry(w, h, d),
        new THREE.MeshLambertMaterial({ color: color }));
    }
    function cyl(rt, rb, h, color, seg) {
      return new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg || 14),
        new THREE.MeshLambertMaterial({ color: color }));
    }
    function disposeGroup(group) {
      group.traverse(function (obj) {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          var mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach(function (m) { if (m.map) m.map.dispose(); m.dispose(); });
        }
      });
      scene.remove(group);
    }
    function floorTexture(kind, rx, rz) {
      var cv = document.createElement('canvas');
      cv.width = 256; cv.height = 256;
      var c = cv.getContext('2d');
      if (kind === 'tatami') {
        c.fillStyle = '#c9bd8a'; c.fillRect(0, 0, 256, 256);
        for (var i = 0; i < 256; i += 4) {
          c.fillStyle = i % 8 === 0 ? 'rgba(160,145,95,0.35)' : 'rgba(230,220,170,0.25)';
          c.fillRect(0, i, 256, 2);
        }
        c.strokeStyle = '#3d5a3a'; c.lineWidth = 14; c.strokeRect(0, 0, 256, 256);
      } else if (kind === 'wood') {
        c.fillStyle = '#b98a58'; c.fillRect(0, 0, 256, 256);
        for (var j = 0; j < 4; j++) {
          c.fillStyle = j % 2 ? '#c2945f' : '#ae7f4f';
          c.fillRect(0, j * 64, 256, 64);
          c.fillStyle = 'rgba(90,60,30,0.5)'; c.fillRect(0, j * 64, 256, 3);
          c.fillRect((j * 97) % 256, j * 64, 3, 64);
        }
      } else if (kind === 'tile') {
        for (var ty = 0; ty < 4; ty++) for (var tx = 0; tx < 4; tx++) {
          c.fillStyle = (tx + ty) % 2 ? '#dfe6e2' : '#9fb8ad';
          c.fillRect(tx * 64, ty * 64, 64, 64);
        }
      } else { // carpet
        c.fillStyle = '#8a7a9e'; c.fillRect(0, 0, 256, 256);
        for (var k = 0; k < 900; k++) {
          c.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,0.08)' : 'rgba(40,30,60,0.12)';
          c.fillRect(Math.random() * 256, Math.random() * 256, 3, 3);
        }
      }
      var tex = new THREE.CanvasTexture(cv);
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(rx, rz);
      return tex;
    }
    function roomFloor(group, kind, x1, x2, z1, z2) {
      var f = new THREE.Mesh(new THREE.PlaneGeometry(x2 - x1, z2 - z1),
        new THREE.MeshLambertMaterial({ map: floorTexture(kind, (x2 - x1) / 3, (z2 - z1) / 3) }));
      f.rotation.x = -Math.PI / 2;
      f.position.set((x1 + x2) / 2, -0.02, (z1 + z2) / 2);
      group.add(f);
    }
    // 仕切り壁（軸平行）。style: 'shoji' | 'fusuma' | 'plain'
    function wallSeg(group, x1, z1, x2, z2, style) {
      var vertical = Math.abs(x2 - x1) < 0.01;
      var len = vertical ? Math.abs(z2 - z1) : Math.abs(x2 - x1);
      if (len < 0.2) return;
      var cx = (x1 + x2) / 2, cz = (z1 + z2) / 2;
      var color = style === 'shoji' ? 0xf6ecd4 : style === 'fusuma' ? 0xe3e8d2 : 0xefe6d4;
      if (style === 'shoji') {
        // 紙の部分はマスごとに破れる（上部は壁）
        var cols = Math.max(1, Math.round(len / 1.8));
        var rows = [[0, 2.2], [2.2, 4.4], [4.4, 6.6]];
        for (var ci = 0; ci < cols; ci++) {
          var t0 = -len / 2 + len * ci / cols, t1 = -len / 2 + len * (ci + 1) / cols;
          rows.forEach(function (row) {
            var cellLen = t1 - t0, cellH = row[1] - row[0];
            var cell = box(vertical ? 0.14 : cellLen, cellH, vertical ? cellLen : 0.14, color);
            var ccx = vertical ? cx : cx + (t0 + t1) / 2;
            var ccz = vertical ? cz + (t0 + t1) / 2 : cz;
            addObstacle(group, cell, ccx, (row[0] + row[1]) / 2, ccz,
              vertical ? 0.3 : cellLen, cellH, vertical ? cellLen : 0.3, '障子');
            var ob = obstacles[obstacles.length - 1];
            ob.breakable = true;
            ob.noSupport = true;
            ob.cellMesh = cell;
          });
        }
        var topPanel = box(vertical ? 0.26 : len, ROOM.ceiling - 6.6,
          vertical ? len : 0.26, 0xefe6d4);
        addObstacle(group, topPanel, cx, (6.6 + ROOM.ceiling) / 2, cz,
          vertical ? 0.34 : len, ROOM.ceiling - 6.6, vertical ? len : 0.34, '壁');
        obstacles[obstacles.length - 1].noSupport = true;
      } else {
        var panel = box(vertical ? 0.26 : len, ROOM.ceiling, vertical ? len : 0.26, color);
        addObstacle(group, panel, cx, ROOM.ceiling / 2, cz,
          vertical ? 0.34 : len, ROOM.ceiling, vertical ? len : 0.34,
          style === 'fusuma' ? '襖' : '壁');
        obstacles[obstacles.length - 1].noSupport = true;
      }
      if (style !== 'plain') {
        for (var gi = 0; gi <= 4; gi++) {
          var bar = box(vertical ? 0.34 : len, 0.13, vertical ? len : 0.34, 0x5a3d24);
          bar.position.set(cx, 0.6 + gi * 1.5, cz);
          group.add(bar);
        }
        var n = Math.max(1, Math.round(len / 2.2));
        for (var vi = 0; vi <= n; vi++) {
          var t = -len / 2 + len * vi / n;
          var vbar = box(vertical ? 0.34 : 0.13, 6.4, vertical ? 0.13 : 0.34, 0x5a3d24);
          vbar.position.set(vertical ? cx : cx + t, 3.2, vertical ? cz + t : cz);
          group.add(vbar);
        }
      }
    }
    // 出入口の上の鴨居（高く飛んでも部屋を跨げない）
    function doorLintel(group, x1, z1, x2, z2) {
      var vertical = Math.abs(x2 - x1) < 0.01;
      var len = vertical ? Math.abs(z2 - z1) : Math.abs(x2 - x1);
      var cx = (x1 + x2) / 2, cz = (z1 + z2) / 2;
      var lintel = box(vertical ? 0.3 : len, ROOM.ceiling - 6.2, vertical ? len : 0.3, 0xe8dcc4);
      addObstacle(group, lintel, cx, (6.2 + ROOM.ceiling) / 2, cz,
        vertical ? 0.4 : len, ROOM.ceiling - 6.2, vertical ? len : 0.4, '鴨居');
      obstacles[obstacles.length - 1].noSupport = true;
      var beam = box(vertical ? 0.44 : len, 0.42, vertical ? len : 0.44, 0x5a3d24);
      beam.position.set(cx, 6.35, cz);
      group.add(beam);
      // 扉枠
      [[x1, z1], [x2, z2]].forEach(function (p) {
        var post = box(0.42, 6.2, 0.42, 0x4a3220);
        post.position.set(p[0], 3.1, p[1]);
        group.add(post);
      });
    }
    function hangingLight(group, x, z) {
      var pivot = new THREE.Group();
      pivot.position.set(x, ROOM.ceiling, z);
      var cord = cyl(0.03, 0.03, 1.7, 0x333333, 6);
      cord.position.y = -0.85;
      pivot.add(cord);
      var shade = new THREE.Mesh(new THREE.ConeGeometry(1.15, 0.95, 16, 1, true),
        new THREE.MeshLambertMaterial({ color: 0xfff2cc, emissive: 0xaa8844, side: THREE.DoubleSide }));
      shade.position.y = -2.05;
      pivot.add(shade);
      var bulb = new THREE.Mesh(new THREE.SphereGeometry(0.34, 12, 10),
        new THREE.MeshBasicMaterial({ color: 0xffe9a8 }));
      bulb.position.y = -2.4;
      pivot.add(bulb);
      group.add(pivot);
      var light = { pivot: pivot, angX: 0, angZ: 0, velX: 0, velZ: 0 };
      hangingLights.push(light);
      obstacles.push({
        minX: x - 1.05, maxX: x + 1.05, minY: 7.35, maxY: 8.55,
        minZ: z - 1.05, maxZ: z + 1.05, name: '照明', mesh: shade,
        onHit: function (impact, vx, vz) {
          light.velX += vz * 0.16;
          light.velZ -= vx * 0.16;
          Sound.thud(0.12);
        }
      });
    }
    // 揺れる照明と崩れたミカンの更新
    function updateDynamics(dt) {
      hangingLights.forEach(function (l) {
        l.velX += (-14 * l.angX - 0.55 * l.velX) * dt;
        l.velZ += (-14 * l.angZ - 0.55 * l.velZ) * dt;
        l.angX = clamp(l.angX + l.velX * dt, -0.85, 0.85);
        l.angZ = clamp(l.angZ + l.velZ * dt, -0.85, 0.85);
        l.pivot.rotation.x = l.angX;
        l.pivot.rotation.z = l.angZ;
      });
      looseMikans.forEach(function (m) {
        if (!m.falling) return;
        m.vel.y -= GRAVITY * dt;
        m.mesh.position.addScaledVector(m.vel, dt);
        var p = m.mesh.position;
        if (p.y < 0.25) {
          p.y = 0.25;
          m.vel.y = Math.abs(m.vel.y) > 1.2 ? -m.vel.y * 0.42 : 0;
          m.vel.x *= 0.86; m.vel.z *= 0.86;
          if (Math.hypot(m.vel.x, m.vel.z) < 0.25 && m.vel.y === 0) m.falling = false;
        }
        m.mesh.rotation.x += m.vel.z * dt * 2.4;
        m.mesh.rotation.z -= m.vel.x * dt * 2.4;
      });
    }

    function buildTerrain() { // 名前は旧来のまま。中身は家
      if (terrain && terrain.group) disposeGroup(terrain.group);
      obstacles = [];
      hangingLights = [];
      looseMikans = [];
      terrain = { group: new THREE.Group() };
      var group = terrain.group;
      var wallMat = new THREE.MeshLambertMaterial({ color: 0xe8dcc4 });

      // 床（部屋ごと）
      roomFloor(group, 'tatami', -9, 3, -6, 14);   // 和室
      roomFloor(group, 'wood', 3, 15, -6, 14);     // リビング
      roomFloor(group, 'tile', -9, 3, 14, 26);     // キッチン
      roomFloor(group, 'wood', 3, 15, 14, 26);     // ダイニング
      roomFloor(group, 'carpet', -9, 3, 26, 38);   // 寝室
      roomFloor(group, 'wood', 3, 15, 26, 38);     // 書斎
      roomFloor(group, 'wood', -9, 15, 38, 41);    // 廊下
      roomFloor(group, 'tile', -9, 0, 41, 49);     // 風呂
      roomFloor(group, 'tile', 0, 6, 41, 49);      // トイレ・洗面
      roomFloor(group, 'wood', 6, 15, 41, 49);     // 玄関

      // 外壁
      var W = ROOM.maxX - ROOM.minX, L = ROOM.maxZ - ROOM.minZ;
      var cxm = (ROOM.minX + ROOM.maxX) / 2, czm = (ROOM.minZ + ROOM.maxZ) / 2;
      [[ROOM.minX - 0.2, czm, 0.4, L + 1], [ROOM.maxX + 0.2, czm, 0.4, L + 1],
       [cxm, ROOM.minZ - 0.2, W + 1, 0.4], [cxm, ROOM.maxZ + 0.2, W + 1, 0.4]].forEach(function (w) {
        var wall = new THREE.Mesh(new THREE.BoxGeometry(w[2], ROOM.ceiling, w[3]), wallMat);
        wall.position.set(w[0], ROOM.ceiling / 2, w[1]);
        group.add(wall);
      });
      // 窓（障子と洋窓）
      function windowPanel(x, z, vertical, shoji) {
        var paper = new THREE.Mesh(new THREE.BoxGeometry(vertical ? 0.14 : 5.6, 4.4, vertical ? 5.6 : 0.14),
          new THREE.MeshLambertMaterial({
            color: shoji ? 0xfdf3d8 : 0xcfe8f4,
            emissive: shoji ? 0x77683f : 0x3a5a6a
          }));
        paper.position.set(x, 4.6, z);
        group.add(paper);
        for (var gi = 0; gi <= 3; gi++) {
          var bar = box(vertical ? 0.2 : 5.6, 0.12, vertical ? 5.6 : 0.2, 0x6b4a2a);
          bar.position.set(x, 2.6 + gi * 1.35, z);
          group.add(bar);
        }
        for (var gj = 0; gj <= 3; gj++) {
          var off = -2.8 + gj * 1.87;
          var vbar = box(vertical ? 0.2 : 0.12, 4.4, vertical ? 0.12 : 0.2, 0x6b4a2a);
          vbar.position.set(vertical ? x : x + off, 4.6, vertical ? z + off : z);
          group.add(vbar);
        }
      }
      windowPanel(ROOM.minX + 0.05, 3, true, true);
      windowPanel(ROOM.minX + 0.05, 20, true, false);
      windowPanel(ROOM.maxX - 0.05, 4, true, false);
      windowPanel(ROOM.maxX - 0.05, 32, true, false);
      windowPanel(9, ROOM.minZ + 0.05, false, false);
      windowPanel(-3, ROOM.maxZ - 0.05, false, false);
      windowPanel(9, ROOM.maxZ - 0.05, false, false);

      // 仕切り壁と出入口
      // 縦 x=3（和室-リビングは障子、それ以外は壁）
      wallSeg(group, 3, -6, 3, 3, 'shoji');
      doorLintel(group, 3, 3, 3, 6);
      wallSeg(group, 3, 6, 3, 17, 'plain');
      doorLintel(group, 3, 17, 3, 20);
      wallSeg(group, 3, 20, 3, 29, 'plain');
      doorLintel(group, 3, 29, 3, 32);
      wallSeg(group, 3, 32, 3, 38, 'plain');
      // 横 z=14（和室側は襖）
      wallSeg(group, -9, 14, -2, 14, 'fusuma');
      doorLintel(group, -2, 14, 1, 14);
      wallSeg(group, 1, 14, 8, 14, 'plain');
      doorLintel(group, 8, 14, 11, 14);
      wallSeg(group, 11, 14, 15, 14, 'plain');
      // 横 z=26
      wallSeg(group, -9, 26, -5, 26, 'plain');
      doorLintel(group, -5, 26, -2, 26);
      wallSeg(group, -2, 26, 6, 26, 'plain');
      doorLintel(group, 6, 26, 9, 26);
      wallSeg(group, 9, 26, 15, 26, 'plain');
      // 横 z=38（寝室・書斎から廊下へ）
      wallSeg(group, -9, 38, -5.5, 38, 'plain');
      doorLintel(group, -5.5, 38, -2.5, 38);
      wallSeg(group, -2.5, 38, 8, 38, 'plain');
      doorLintel(group, 8, 38, 11, 38);
      wallSeg(group, 11, 38, 15, 38, 'plain');
      // 横 z=41（廊下から風呂・トイレ・玄関へ）
      wallSeg(group, -9, 41, -5.5, 41, 'plain');
      doorLintel(group, -5.5, 41, -2.5, 41);
      wallSeg(group, -2.5, 41, 1.5, 41, 'plain');
      doorLintel(group, 1.5, 41, 4.5, 41);
      wallSeg(group, 4.5, 41, 9, 41, 'plain');
      doorLintel(group, 9, 41, 12, 41);
      wallSeg(group, 12, 41, 15, 41, 'plain');
      wallSeg(group, 0, 41, 0, 49, 'plain');
      wallSeg(group, 6, 41, 6, 49, 'plain');

      // 天井と梁
      var ceiling = new THREE.Mesh(new THREE.BoxGeometry(W + 1, 0.35, L + 1),
        new THREE.MeshLambertMaterial({ color: 0xd9c9a8 }));
      ceiling.position.set(cxm, ROOM.ceiling + 0.18, czm);
      group.add(ceiling);
      [[3, czm, 0.55, L], [cxm, 14, W, 0.55], [cxm, 26, W, 0.55]].forEach(function (b) {
        var beam = box(b[2], 0.5, b[3], 0x4a3220);
        beam.position.set(b[0], ROOM.ceiling - 0.25, b[1]);
        group.add(beam);
      });

      // 吊り下げ照明（部屋ごと。ぶつかると揺れる）
      hangingLight(group, -3, 7);
      hangingLight(group, 9, 7);
      hangingLight(group, -3, 20);
      hangingLight(group, 9, 20);
      hangingLight(group, -3, 32);
      hangingLight(group, 9, 32);
      hangingLight(group, 3, 39.5);
      hangingLight(group, -4.5, 45);
      hangingLight(group, 3, 45);
      hangingLight(group, 10.5, 45);

      buildFurniture(group);
      buildNewYearDecor(group);

      // 鏡餅（台＋餅）と床の間の板にも当たり判定
      obstacles.push({
        minX: -1.3, maxX: 1.3, minY: 0.36, maxY: 1.9,
        minZ: -1.3, maxZ: 1.3, name: '鏡餅', mesh: null
      });
      obstacles.push({
        minX: -4.7, maxX: 4.7, minY: 0, maxY: 0.36,
        minZ: -4.9, maxZ: 0.7, name: '床の間', mesh: null
      });

      // 視線を塞ぐ物は全部透かせるように、家の部品を登録する
      fadeMeshes = fadeMeshes.filter(function (f) { return !f.fromTerrain; });
      var obstacleMeshes = {};
      obstacles.forEach(function (o) { if (o.mesh) obstacleMeshes[o.mesh.uuid] = true; });
      group.traverse(function (obj) {
        if (!obj.isMesh || obstacleMeshes[obj.uuid]) return;
        var bb = new THREE.Box3().setFromObject(obj);
        if (!isFinite(bb.min.x) || bb.max.y - bb.min.y < 0.45) return; // 床・ラグ等は除く
        if (obj.material && obj.material.clone) obj.material = obj.material.clone();
        fadeMeshes.push({
          minX: bb.min.x, maxX: bb.max.x, minY: bb.min.y, maxY: bb.max.y,
          minZ: bb.min.z, maxZ: bb.max.z, mesh: obj, fromTerrain: true
        });
      });

      scene.add(group);
    }

    // 正月の飾り付け
    function buildNewYearDecor(group) {
      // 門松（床の間の両脇とリビングの隅）
      function kadomatsu(x, z) {
        var pot = cyl(0.62, 0.5, 0.85, 0x8a6a3a, 12);
        addObstacle(group, pot, x, 0.42, z, 1.25, 0.85, 1.25, '門松');
        var straw = cyl(0.66, 0.66, 0.22, 0xd9b86a, 12);
        straw.position.set(x, 0.95, z);
        group.add(straw);
        [[-0.26, 1.9], [0, 2.45], [0.26, 1.9]].forEach(function (b) {
          var bamboo = cyl(0.15, 0.15, b[1], 0x7fae4c, 10);
          bamboo.position.set(x + b[0], 0.85 + b[1] / 2, z);
          bamboo.rotation.z = b[0] * 0.3;
          group.add(bamboo);
          var cut = cyl(0.15, 0.15, 0.06, 0xe8f0c8, 10);
          cut.position.set(x + b[0] * 1.35, 0.85 + b[1], z);
          cut.rotation.z = b[0] * 0.3;
          group.add(cut);
        });
        for (var i = 0; i < 5; i++) {
          var pine = new THREE.Mesh(new THREE.SphereGeometry(rand(0.34, 0.5), 10, 8),
            new THREE.MeshLambertMaterial({ color: 0x2e6b34 }));
          pine.position.set(x + rand(-0.55, 0.55), rand(1.1, 1.9), z + rand(-0.45, 0.45));
          pine.scale.y = 0.75;
          group.add(pine);
        }
        for (var j = 0; j < 7; j++) {
          var berry = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6),
            new THREE.MeshLambertMaterial({ color: 0xc73e1d }));
          berry.position.set(x + rand(-0.6, 0.6), rand(1.1, 2.0), z + rand(-0.55, 0.55));
          group.add(berry);
        }
        var ribbon = box(1.3, 0.16, 0.1, 0xc73e1d);
        ribbon.position.set(x, 0.62, z - 0.58);
        group.add(ribbon);
      }
      kadomatsu(-5.6, 1.8);
      kadomatsu(2.0, 12.8);
      kadomatsu(13.8, -4.6);

      // しめ縄（出入口の上と壁）
      function shimenawa(x, y, z, rotY) {
        var g = new THREE.Group();
        var ring = new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.24, 10, 22),
          new THREE.MeshLambertMaterial({ color: 0xd9b86a }));
        g.add(ring);
        var mikan = new THREE.Mesh(new THREE.SphereGeometry(0.3, 12, 10),
          new THREE.MeshLambertMaterial({ color: 0xff8500 }));
        mikan.position.y = 0.95;
        g.add(mikan);
        [-0.45, 0, 0.45].forEach(function (o) {
          var shide = box(0.24, 0.85, 0.05, 0xffffff);
          shide.position.set(o, -1.15, 0.1);
          shide.rotation.z = o * 0.7;
          g.add(shide);
        });
        var ribbon = box(0.5, 0.34, 0.08, 0xc73e1d);
        ribbon.position.set(0, -0.55, 0.22);
        g.add(ribbon);
        g.position.set(x, y, z);
        g.rotation.y = rotY;
        group.add(g);
      }
      shimenawa(3, 7.6, 4.5, Math.PI / 2);
      shimenawa(-0.5, 7.6, 14, 0);
      shimenawa(9.5, 7.6, 14, 0);
      shimenawa(-3.5, 7.6, 26, 0);
      shimenawa(9, 7.8, -5.8, 0);

      // 凧（リビングの壁）
      (function kite() {
        var cv = document.createElement('canvas');
        cv.width = 256; cv.height = 320;
        var c = cv.getContext('2d');
        c.fillStyle = '#fdf6e0'; c.fillRect(0, 0, 256, 320);
        c.fillStyle = '#c73e1d';
        c.beginPath(); c.arc(128, 120, 72, 0, Math.PI * 2); c.fill();
        c.fillStyle = '#2e2a24';
        c.font = '900 72px serif'; c.textAlign = 'center';
        c.fillText('寿', 128, 148);
        c.strokeStyle = '#5a3d24'; c.lineWidth = 8;
        c.beginPath(); c.moveTo(128, 0); c.lineTo(128, 320);
        c.moveTo(0, 110); c.lineTo(256, 110); c.stroke();
        var kiteMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 3.3),
          new THREE.MeshLambertMaterial({ map: new THREE.CanvasTexture(cv), side: THREE.DoubleSide }));
        kiteMesh.rotation.y = -Math.PI / 2;
        kiteMesh.rotation.z = 0.12;
        kiteMesh.position.set(14.75, 6.2, 11);
        group.add(kiteMesh);
        for (var i = 0; i < 6; i++) {
          var tail = box(0.34, 0.12, 0.05, i % 2 ? 0xc73e1d : 0xffffff);
          tail.position.set(14.75, 4.3 - i * 0.42, 11 + Math.sin(i * 1.2) * 0.35);
          tail.rotation.y = -Math.PI / 2;
          group.add(tail);
        }
      })();

      // 紅白のガーランド（天井の隅に渡す）
      function garland(x1, z1, x2, z2) {
        var n = 16;
        for (var i = 0; i <= n; i++) {
          var t = i / n;
          var sag = Math.sin(t * Math.PI) * 1.1;
          var ball = new THREE.Mesh(new THREE.SphereGeometry(0.17, 10, 8),
            new THREE.MeshLambertMaterial({ color: i % 2 ? 0xc73e1d : 0xffffff }));
          ball.position.set(x1 + (x2 - x1) * t, 9.2 - sag, z1 + (z2 - z1) * t);
          group.add(ball);
        }
      }
      garland(-8.6, 13.6, 2.6, 13.6);
      garland(3.4, -5.6, 14.6, -5.6);
      garland(-8.6, 25.6, 2.6, 25.6);
      garland(3.4, 37.6, 14.6, 37.6);

      // 廊下のランナーマットと額縁
      var runner = box(20, 0.07, 1.9, 0x7a3a5a);
      runner.position.set(3, 0.04, 39.5);
      group.add(runner);
      [-6, 3, 12].forEach(function (x) {
        var frame = box(1.7, 2.2, 0.12, 0x5a3d24);
        frame.position.set(x, 5.2, 38.25);
        group.add(frame);
        var art = box(1.4, 1.9, 0.06, 0xf2e8d8);
        art.position.set(x, 5.2, 38.34);
        group.add(art);
        var sun = cyl(0.42, 0.42, 0.08, 0xc73e1d, 16);
        sun.rotation.x = Math.PI / 2;
        sun.position.set(x, 5.55, 38.4);
        group.add(sun);
      });

      // 梅の枝の花瓶（ダイニングテーブルと机の上）
      function umeVase(x, y, z) {
        var vase = cyl(0.3, 0.42, 0.95, 0x3a5a7a, 12);
        vase.position.set(x, y + 0.48, z);
        group.add(vase);
        for (var i = 0; i < 4; i++) {
          var branch = cyl(0.03, 0.05, 1.9, 0x4a3220, 6);
          branch.position.set(x + (i - 1.5) * 0.2, y + 1.7, z);
          branch.rotation.z = (i - 1.5) * 0.32;
          group.add(branch);
          for (var j = 0; j < 5; j++) {
            var blossom = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 6),
              new THREE.MeshLambertMaterial({ color: j % 2 ? 0xf2a8bc : 0xffffff }));
            blossom.position.set(
              x + (i - 1.5) * (0.35 + j * 0.16),
              y + 1.5 + j * 0.34, z + rand(-0.15, 0.15));
            group.add(blossom);
          }
        }
      }
      umeVase(10.6, 1.98, 20);
      umeVase(6.8, 2.02, 35.8);

      // 小さな鏡餅（リビングのローテーブル）
      (function miniKagami() {
        var dai = box(1.5, 0.14, 1.5, 0x8a5a2b);
        dai.position.set(7.6, 1.34, 7);
        group.add(dai);
        var lower = new THREE.Mesh(new THREE.SphereGeometry(0.62, 18, 12),
          new THREE.MeshLambertMaterial({ color: 0xfffaf0 }));
        lower.scale.y = 0.52; lower.position.set(7.6, 1.68, 7);
        group.add(lower);
        var upper = new THREE.Mesh(new THREE.SphereGeometry(0.43, 18, 12),
          new THREE.MeshLambertMaterial({ color: 0xfffaf0 }));
        upper.scale.y = 0.55; upper.position.set(7.6, 2.0, 7);
        group.add(upper);
        var mikan = new THREE.Mesh(new THREE.SphereGeometry(0.24, 12, 10),
          new THREE.MeshLambertMaterial({ color: 0xff8500 }));
        mikan.position.set(7.6, 2.42, 7);
        group.add(mikan);
      })();
    }

    // 家具（配置は毎ゲーム少しランダム。裏側も作り込む）
    function buildFurniture(group) {
      var wood = 0x8a5a2b, darkWood = 0x5a3d24;

      // ---- 和室 ----
      // ちゃぶ台（湯呑みとミカンの山。ミカンはぶつかると崩れる）
      (function chabudai() {
        var cx = rand(-3.6, -2.4), cz = 8;
        var top = cyl(2.5, 2.5, 0.28, wood, 24);
        addObstacle(group, top, cx, 1.55, cz, 4.6, 0.3, 4.6, 'ちゃぶ台');
        [[-1.5, -1.5], [1.5, -1.5], [-1.5, 1.5], [1.5, 1.5]].forEach(function (o) {
          var leg = cyl(0.16, 0.2, 1.45, darkWood, 8);
          leg.position.set(cx + o[0], 0.72, cz + o[1]);
          group.add(leg);
        });
        for (var i = 0; i < 3; i++) {
          var cup = cyl(0.24, 0.18, 0.34, 0xe8f0f2, 10);
          cup.position.set(cx + rand(-1.5, 1.5), 1.86, cz + rand(-1.5, 1.5));
          group.add(cup);
          var tea = cyl(0.2, 0.2, 0.05, 0x6a8a3a, 10);
          tea.position.copy(cup.position); tea.position.y += 0.16;
          group.add(tea);
        }
        var bowl = cyl(0.85, 0.5, 0.4, 0x3a5a7a, 14);
        bowl.position.set(cx + 0.7, 1.9, cz - 0.5);
        group.add(bowl);
        [[-0.26, 0.27, -0.15], [0.26, 0.27, -0.15], [0, 0.27, 0.3], [0, 0.66, 0]].forEach(function (o) {
          var m = new THREE.Mesh(new THREE.SphereGeometry(0.25, 14, 12),
            new THREE.MeshLambertMaterial({ color: 0xff8500 }));
          m.position.set(cx + 0.7 + o[0], 1.95 + o[1], cz - 0.5 + o[2]);
          var leaf = box(0.24, 0.05, 0.15, 0x2e8b3a);
          leaf.position.y = 0.27;
          leaf.rotation.z = 0.5;
          m.add(leaf);
          group.add(m);
          var entry = { mesh: m, vel: new THREE.Vector3(), falling: false };
          looseMikans.push(entry);
          var ob = {
            minX: m.position.x - 0.27, maxX: m.position.x + 0.27,
            minY: m.position.y - 0.27, maxY: m.position.y + 0.27,
            minZ: m.position.z - 0.27, maxZ: m.position.z + 0.27,
            name: 'ちゃぶ台のミカン', mesh: m,
            onHit: function (impact, vx, vz) {
              if (entry.falling) return;
              entry.falling = true;
              ob.disabled = true;
              entry.vel.set(vx * 0.32 + rand(-0.6, 0.6), 1.6, vz * 0.32 + rand(-0.6, 0.6));
              showMsg('ミカンが崩れた！', 1000);
            }
          };
          obstacles.push(ob);
        });
      })();
      // 座布団の山
      (function zabuton() {
        var cx = rand(0.2, 1.4), cz = 11.5;
        var colors = [0x7a3a5a, 0x3a5a7a, 0x5a7a3a, 0xa85a3a];
        for (var i = 0; i < 4; i++) {
          var z = box(2.7, 0.42, 2.7, colors[i]);
          z.rotation.y = rand(-0.22, 0.22);
          if (i === 3) {
            // 判定は床から一番上の座布団の上面（1.68）まで。見た目より高くしない
            addObstacle(group, z, cx, 0.84, cz, 2.8, 1.68, 2.8, '座布団');
            z.position.y = 0.21 + i * 0.42;
          }
          else { z.position.set(cx, 0.21 + i * 0.42, cz); group.add(z); }
        }
      })();
      // タンス（西の壁際。引き出しは表も裏も）
      (function tansu() {
        var cx = -7.9, cz = rand(3.5, 5.5);
        var body = box(1.7, 4.6, 5.6, 0x7a4a26);
        addObstacle(group, body, cx, 2.3, cz, 1.7, 4.6, 5.6, 'タンス');
        [-1, 1].forEach(function (face) {
          for (var r = 0; r < 3; r++) {
            for (var c = 0; c < 2; c++) {
              var drawer = box(0.1, 1.3, 2.5, 0x8f5c30);
              drawer.position.set(cx + face * 0.9, 0.85 + r * 1.45, cz - 1.38 + c * 2.76);
              group.add(drawer);
              var handle = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.05, 8, 14),
                new THREE.MeshLambertMaterial({ color: 0x333333 }));
              handle.rotation.y = Math.PI / 2;
              handle.position.set(cx + face * 1.0, 0.85 + r * 1.45, cz - 1.38 + c * 2.76);
              group.add(handle);
            }
          }
        });
      })();
      // だるま（顔も背中も）
      (function daruma() {
        var dx = rand(-6.8, -6.0), dz = 10.5;
        var body = new THREE.Mesh(new THREE.SphereGeometry(0.95, 16, 14),
          new THREE.MeshLambertMaterial({ color: 0xc73e1d }));
        body.scale.y = 1.12;
        addObstacle(group, body, dx, 1.0, dz, 1.85, 2.0, 1.85, 'だるま');
        [-1, 1].forEach(function (face) {
          var f = new THREE.Mesh(new THREE.CircleGeometry(0.52, 16),
            new THREE.MeshLambertMaterial({ color: 0xf6e3c8 }));
          f.position.set(dx, 1.25, dz + face * 0.92);
          if (face < 0) f.rotation.y = Math.PI;
          group.add(f);
        });
      })();
      // フロアランプ
      (function floorLamp() {
        var lx = -7.8, lz = 12.3;
        var pole = cyl(0.09, 0.13, 3.6, 0x444444, 8);
        addObstacle(group, pole, lx, 1.8, lz, 0.5, 3.6, 0.5, 'フロアランプ');
        var shade = new THREE.Mesh(new THREE.ConeGeometry(0.95, 1.15, 14, 1, true),
          new THREE.MeshLambertMaterial({ color: 0xffe9b8, emissive: 0x997733, side: THREE.DoubleSide }));
        shade.position.set(lx, 3.95, lz);
        group.add(shade);
      })();

      // ---- リビング（洋室） ----
      (function living() {
        // ソファ（背もたれ・肘掛け・クッション、裏側も）
        var sx = 10.4, sz = 2.3; // 障子から離して置く
        var seat = box(5.6, 1.3, 2.4, 0x5a7a9e);
        addObstacle(group, seat, sx, 0.95, sz, 5.6, 1.9, 2.4, 'ソファ');
        var back = box(5.6, 2.2, 0.7, 0x4a6a8e);
        addObstacle(group, back, sx, 2.2, sz - 1.05, 5.6, 2.2, 0.7, 'ソファ');
        [-2.6, 2.6].forEach(function (o) {
          var arm = box(0.7, 1.1, 2.4, 0x4a6a8e);
          addObstacle(group, arm, sx + o, 1.9, sz, 0.7, 1.1, 2.4, 'ソファ');
        });
        [-1.4, 1.4].forEach(function (o) {
          var cushion = box(2.4, 0.5, 1.9, 0x7a9ec4);
          cushion.position.set(sx + o, 1.65, sz + 0.1);
          group.add(cushion);
        });
        // ローテーブルとラグ
        var rug = box(7, 0.08, 5, 0xa85a6a);
        rug.position.set(9, 0.04, 7);
        group.add(rug);
        var table = box(3.6, 0.24, 2.0, wood);
        // 判定は床から天板の上面（0.77）まで。見た目より高くしない
        addObstacle(group, table, 9, 0.385, 7, 3.6, 0.77, 2.0, 'ローテーブル');
        table.position.y = 0.65;
        [[-1.5, -0.8], [1.5, -0.8], [-1.5, 0.8], [1.5, 0.8]].forEach(function (o) {
          var leg = box(0.18, 1.05, 0.18, darkWood);
          leg.position.set(9 + o[0], 0.52, 7 + o[1]);
          group.add(leg);
        });
        // テレビ（東の壁際。画面も背面も）
        var tx = 14.1, tz = 7;
        var stand = box(1.5, 1.5, 4.6, darkWood);
        addObstacle(group, stand, tx, 0.75, tz, 1.5, 1.5, 4.6, 'テレビ台');
        var screen = box(0.24, 2.7, 4.3, 0x1a2430);
        addObstacle(group, screen, tx, 3.0, tz, 0.4, 2.7, 4.3, 'テレビ');
        var picture = new THREE.Mesh(new THREE.PlaneGeometry(4.0, 2.4),
          new THREE.MeshBasicMaterial({ color: 0x7ec8e8 }));
        picture.rotation.y = -Math.PI / 2;
        picture.position.set(tx - 0.16, 3.0, tz);
        group.add(picture);
        var tvBack = box(0.1, 1.8, 2.6, 0x2a3440);
        tvBack.position.set(tx + 0.2, 3.0, tz);
        group.add(tvBack);
        // 観葉植物
        var px = 13.6, pz = 12.2;
        var pot = cyl(0.85, 0.65, 1.25, 0xa85a3a, 12);
        addObstacle(group, pot, px, 0.62, pz, 1.7, 1.25, 1.7, '植木鉢');
        for (var i = 0; i < 6; i++) {
          var leafBall = new THREE.Mesh(new THREE.SphereGeometry(rand(0.55, 0.95), 10, 8),
            new THREE.MeshLambertMaterial({ color: 0x2e7d3a }));
          leafBall.position.set(px + rand(-0.9, 0.9), rand(2.0, 3.6), pz + rand(-0.7, 0.7));
          group.add(leafBall);
        }
      })();

      // ---- キッチン ----
      (function kitchen() {
        // カウンター（西の壁際。扉は表も裏も）
        var cx = -7.7, cz = 20;
        var counter = box(2.2, 2.2, 9, 0xd8d2c4);
        addObstacle(group, counter, cx, 1.1, cz, 2.2, 2.2, 9, 'キッチンカウンター');
        var counterTop = box(2.5, 0.18, 9.3, 0x8a94a0);
        counterTop.position.set(cx, 2.3, cz);
        group.add(counterTop);
        [-1, 1].forEach(function (face) {
          for (var i = 0; i < 4; i++) {
            var door = box(0.1, 1.7, 1.9, 0xb8c4bc);
            door.position.set(cx + face * 1.15, 1.05, cz - 3.3 + i * 2.2);
            group.add(door);
          }
        });
        var sink = box(1.6, 0.15, 2.4, 0x6a7680);
        sink.position.set(cx, 2.42, cz - 1.5);
        group.add(sink);
        var faucet = cyl(0.07, 0.07, 0.9, 0xc0c6cc, 8);
        faucet.position.set(cx - 0.7, 2.85, cz - 1.5);
        group.add(faucet);
        // 冷蔵庫（取っ手は表も裏も）
        var fx = -7.6, fz = 24.6;
        var fridge = box(2.4, 5.2, 2.2, 0xe4e8ea);
        addObstacle(group, fridge, fx, 2.6, fz, 2.4, 5.2, 2.2, '冷蔵庫');
        [-1, 1].forEach(function (face) {
          var split = box(0.08, 0.08, 2.0, 0x9aa4aa);
          split.position.set(fx + face * 1.22, 3.6, fz);
          group.add(split);
          var handle = box(0.12, 1.6, 0.16, 0x8a949a);
          handle.position.set(fx + face * 1.28, 2.9, fz - 0.85);
          group.add(handle);
        });
        // アイランド台
        var island = box(4.2, 2.1, 2.2, 0xc4b498);
        addObstacle(group, island, -2.5, 1.05, 20.5, 4.2, 2.1, 2.2, 'アイランド台');
        var islandTop = box(4.5, 0.16, 2.5, wood);
        islandTop.position.set(-2.5, 2.18, 20.5);
        group.add(islandTop);
      })();

      // ---- ダイニング ----
      (function dining() {
        var tx = 9, tz = 20;
        var table = box(5.2, 0.26, 3.0, wood);
        addObstacle(group, table, tx, 1.85, tz, 5.2, 0.3, 3.0, 'ダイニングテーブル');
        [[-2.3, -1.2], [2.3, -1.2], [-2.3, 1.2], [2.3, 1.2]].forEach(function (o) {
          var leg = box(0.22, 1.75, 0.22, darkWood);
          leg.position.set(tx + o[0], 0.87, tz + o[1]);
          group.add(leg);
        });
        // 椅子（背もたれつき、両側に）
        [-1.6, 0, 1.6].forEach(function (o) {
          [-1, 1].forEach(function (side) {
            var seat = box(1.3, 0.18, 1.3, 0xa8763e);
            addObstacle(group, seat, tx + o, 1.15, tz + side * 2.5, 1.3, 0.2, 1.3, '椅子');
            var backrest = box(1.3, 1.7, 0.16, 0xa8763e);
            addObstacle(group, backrest, tx + o, 2.05, tz + side * 3.1, 1.3, 1.7, 0.24, '椅子');
            [[-0.55, -0.55], [0.55, -0.55], [-0.55, 0.55], [0.55, 0.55]].forEach(function (lo) {
              var leg = box(0.14, 1.1, 0.14, darkWood);
              leg.position.set(tx + o + lo[0], 0.55, tz + side * 2.5 + lo[1]);
              group.add(leg);
            });
          });
        });
        // サイドボード（東の壁際）
        var sb = box(1.6, 2.4, 6, 0x7a5a34);
        addObstacle(group, sb, 14.1, 1.2, 20, 1.6, 2.4, 6, 'サイドボード');
        [-1, 1].forEach(function (face) {
          for (var i = 0; i < 3; i++) {
            var door = box(0.1, 1.9, 1.7, 0x8f6c40);
            door.position.set(14.1 + face * 0.85, 1.2, 18 + i * 2);
            group.add(door);
          }
        });
      })();

      // ---- 寝室 ----
      (function bedroom() {
        var bx = -4, bz = 32.5;
        var frame = box(4.6, 1.1, 7.6, darkWood);
        addObstacle(group, frame, bx, 1.01, bz, 4.6, 2.02, 7.6, 'ベッド');
        var mattress = box(4.3, 0.7, 7.2, 0xf2eee2);
        mattress.position.set(bx, 1.45, bz);
        group.add(mattress);
        var blanket = box(4.4, 0.35, 4.6, 0x7a9ec4);
        blanket.position.set(bx, 1.85, bz + 1.1);
        group.add(blanket);
        var pillow = box(2.2, 0.45, 1.4, 0xffffff);
        addObstacle(group, pillow, bx, 1.95, bz - 2.7, 2.2, 0.45, 1.4, '枕');
        var headboard = box(4.6, 3.0, 0.35, darkWood);
        addObstacle(group, headboard, bx, 2.2, bz - 3.9, 4.6, 3.0, 0.4, 'ベッド');
        // ワードローブ（西の壁際）
        var wardrobe = box(1.9, 6.0, 6.4, 0x6a4a2e);
        addObstacle(group, wardrobe, -7.9, 3.0, 31, 1.9, 6.0, 6.4, 'ワードローブ');
        [-1, 1].forEach(function (face) {
          for (var i = 0; i < 3; i++) {
            var door = box(0.1, 5.4, 1.9, 0x7d5836);
            door.position.set(-7.9 + face * 1.0, 3.0, 29 + i * 2.05);
            group.add(door);
          }
        });
      })();

      // ---- 書斎 ----
      (function study() {
        // 本棚（東の壁際。本は表も裏も）
        var sx = 14.1, sz = 32;
        var frame = box(1.3, 5.6, 7.2, darkWood);
        addObstacle(group, frame, sx, 2.8, sz, 1.3, 5.6, 7.2, '本棚');
        var bookColors = [0xc73e1d, 0x2e6b9e, 0x3a8a4a, 0xe8a13a, 0x7a4a9e, 0xd9d0b8];
        [-1, 1].forEach(function (face) {
          for (var shelf = 0; shelf < 3; shelf++) {
            var bz = sz - 3.2;
            while (bz < sz + 3.0) {
              var bw = rand(0.26, 0.46), bh = rand(1.05, 1.5);
              var book = box(0.8, bh, bw, bookColors[Math.floor(Math.random() * bookColors.length)]);
              book.position.set(sx + face * 0.55, 0.8 + shelf * 1.75 + bh / 2, bz + bw / 2);
              group.add(book);
              bz += bw + 0.06;
            }
          }
        });
        // 机と椅子
        var desk = box(4.6, 0.24, 2.4, wood);
        addObstacle(group, desk, 8.5, 1.9, 35.8, 4.6, 0.28, 2.4, '机');
        [[-2.0, -0.95], [2.0, -0.95], [-2.0, 0.95], [2.0, 0.95]].forEach(function (o) {
          var leg = box(0.2, 1.8, 0.2, darkWood);
          leg.position.set(8.5 + o[0], 0.9, 35.8 + o[1]);
          group.add(leg);
        });
        var monitor = box(2.2, 1.5, 0.14, 0x1a2430);
        addObstacle(group, monitor, 8.5, 2.95, 36.5, 2.2, 1.5, 0.24, 'モニター');
        var monScreen = new THREE.Mesh(new THREE.PlaneGeometry(2.0, 1.3),
          new THREE.MeshBasicMaterial({ color: 0xa8d8f0 }));
        monScreen.rotation.y = Math.PI;
        monScreen.position.set(8.5, 2.95, 36.41);
        group.add(monScreen);
        var chairSeat = box(1.5, 0.2, 1.5, 0x445566);
        addObstacle(group, chairSeat, 8.5, 1.25, 33.6, 1.5, 0.22, 1.5, '椅子');
        var chairBack = box(1.5, 1.9, 0.18, 0x445566);
        addObstacle(group, chairBack, 8.5, 2.3, 32.9, 1.5, 1.9, 0.26, '椅子');
        // こたつ（書斎の隅）
        var cx = 5.2, cz = 29.5;
        var futon = box(4.4, 1.3, 4.4, 0xb84a3a);
        addObstacle(group, futon, cx, 0.76, cz, 4.4, 1.53, 4.4, 'こたつ');
        var kotatsuTop = box(3.7, 0.22, 3.7, wood);
        kotatsuTop.position.set(cx, 1.42, cz);
        group.add(kotatsuTop);
      })();
      // ---- 風呂 ----
      (function bath() {
        var tub = box(6.4, 2.0, 3.6, 0xf2f6f8);
        addObstacle(group, tub, -5.2, 1.0, 46.8, 6.4, 2.0, 3.6, '風呂');
        var water = box(5.8, 0.18, 3.0, 0x7ec8e8);
        water.position.set(-5.2, 1.95, 46.8);
        group.add(water);
        var duck = new THREE.Mesh(new THREE.SphereGeometry(0.42, 12, 10),
          new THREE.MeshLambertMaterial({ color: 0xffd23a }));
        duck.position.set(-6.6, 2.25, 46.4);
        group.add(duck);
        var duckHead = new THREE.Mesh(new THREE.SphereGeometry(0.28, 12, 10),
          new THREE.MeshLambertMaterial({ color: 0xffd23a }));
        duckHead.position.set(-6.6, 2.72, 46.15);
        group.add(duckHead);
        var beak = box(0.34, 0.12, 0.3, 0xff8500);
        beak.position.set(-6.6, 2.68, 45.85);
        group.add(beak);
        var showerHead = cyl(0.42, 0.2, 0.35, 0xc0c6cc, 12);
        showerHead.position.set(-8.2, 6.4, 43);
        group.add(showerHead);
        var showerPipe = cyl(0.07, 0.07, 4.6, 0xc0c6cc, 8);
        showerPipe.position.set(-8.55, 4.2, 43);
        group.add(showerPipe);
        var stool = cyl(0.75, 0.85, 0.85, 0xe8a8b8, 12);
        addObstacle(group, stool, -7.6, 0.42, 47.6, 1.6, 0.85, 1.6, '風呂椅子');
        var basin = cyl(0.85, 0.6, 0.45, 0xe8a8b8, 14);
        basin.position.set(-6.2, 0.23, 43.2);
        group.add(basin);
      })();

      // ---- トイレ・洗面 ----
      (function toilet() {
        var tank = box(2.0, 2.2, 0.8, 0xffffff);
        addObstacle(group, tank, 3, 2.3, 48.3, 2.0, 2.2, 0.85, 'トイレ');
        var bowl = cyl(0.95, 0.55, 1.35, 0xffffff, 16);
        addObstacle(group, bowl, 3, 0.68, 46.9, 1.9, 1.35, 2.2, 'トイレ');
        var seat = cyl(1.0, 1.0, 0.18, 0xe8f0f2, 16);
        seat.position.set(3, 1.45, 46.9);
        group.add(seat);
        var paper = cyl(0.34, 0.34, 0.55, 0xffffff, 12);
        paper.rotation.z = Math.PI / 2;
        paper.position.set(1.1, 2.6, 47.6);
        group.add(paper);
        var sink = box(2.6, 2.35, 1.7, 0xffffff);
        // 洗面台は床から上面（2.35）までの見た目と判定をそろえる
        addObstacle(group, sink, 4.6, 1.175, 42.6, 2.6, 2.35, 1.7, '洗面台');
        var mirror = box(2.2, 2.8, 0.12, 0xcfe8f4);
        mirror.position.set(4.6, 4.6, 41.7); // 洗面台の後ろの壁際
        group.add(mirror);
        var faucet = cyl(0.09, 0.09, 0.8, 0xc0c6cc, 8);
        faucet.position.set(4.6, 2.75, 42.1);
        group.add(faucet);
      })();

      // ---- 玄関 ----
      (function genkan() {
        var step = box(7.5, 0.55, 2.6, 0x9a8a7a);
        addObstacle(group, step, 10.5, 0.27, 47.4, 7.5, 0.55, 2.6, '玄関の段差');
        var door = box(3.6, 7.2, 0.35, 0x6a4a2e);
        addObstacle(group, door, 10.5, 3.6, 48.75, 3.6, 7.2, 0.4, '玄関ドア');
        var knob = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 8),
          new THREE.MeshLambertMaterial({ color: 0xd9b86a }));
        knob.position.set(9.2, 3.4, 48.45);
        group.add(knob);
        var shoebox = box(1.7, 4.6, 5.5, 0xa8763e);
        addObstacle(group, shoebox, 14.0, 2.3, 44.5, 1.7, 4.6, 5.5, '下駄箱');
        [-1, 1].forEach(function (face) {
          for (var i = 0; i < 3; i++) {
            var d = box(0.1, 1.3, 5.1, 0x8f6c40);
            d.position.set(14.0 + face * 0.9, 0.9 + i * 1.5, 44.5);
            group.add(d);
          }
        });
        // 靴
        [[8.6, 47.2, 0xc73e1d], [9.4, 47.2, 0x3a5a7a], [12.2, 47.3, 0x445566]].forEach(function (sh) {
          var shoe = box(0.55, 0.35, 1.15, sh[2]);
          shoe.position.set(sh[0], 0.72, sh[1]);
          group.add(shoe);
          var toe = box(0.55, 0.22, 0.5, 0xffffff);
          toe.position.set(sh[0], 0.66, sh[1] - 0.75);
          group.add(toe);
        });
        var umbrellaStand = cyl(0.65, 0.55, 1.9, 0x7a8a9a, 12);
        addObstacle(group, umbrellaStand, 7.0, 0.95, 47.8, 1.3, 1.9, 1.3, '傘立て');
        [[0xc73e1d, -0.18], [0x3a5a7a, 0.16]].forEach(function (um) {
          var umb = cyl(0.06, 0.3, 3.4, um[0], 8);
          umb.position.set(7.0 + um[1], 3.2, 47.8);
          umb.rotation.z = um[1] * 1.4;
          group.add(umb);
        });
        // 正月のしめ縄を玄関ドアにも
        var ring = new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.22, 10, 22),
          new THREE.MeshLambertMaterial({ color: 0xd9b86a }));
        ring.position.set(10.5, 5.6, 48.45);
        group.add(ring);
      })();
    }

    // ---------- 鏡餅ティーとミカン ----------
    function mikanTexture(crackStage) {
      var cv = document.createElement('canvas');
      cv.width = 256; cv.height = 256;
      var c = cv.getContext('2d');
      var grad = c.createLinearGradient(0, 0, 0, 256);
      grad.addColorStop(0, '#ffa02e'); grad.addColorStop(0.55, '#ff8500'); grad.addColorStop(1, '#f56a00');
      c.fillStyle = grad; c.fillRect(0, 0, 256, 256);
      for (var i = 0; i < 900; i++) {
        c.fillStyle = Math.random() < 0.5 ? 'rgba(255,190,90,0.5)' : 'rgba(215,95,0,0.45)';
        c.beginPath();
        c.arc(Math.random() * 256, Math.random() * 256, rand(0.8, 2.2), 0, Math.PI * 2);
        c.fill();
      }
      if (crackStage > 0) {
        c.strokeStyle = 'rgba(120,45,0,0.9)';
        c.lineCap = 'round';
        var cracks = 2 + crackStage * 3;
        for (var k = 0; k < cracks; k++) {
          var x = (k / cracks) * 256 + rand(-14, 14), y = rand(46, 150);
          c.lineWidth = 2.2 + crackStage * 1.3;
          c.beginPath(); c.moveTo(x, y);
          var segs = 3 + crackStage;
          for (var s2 = 0; s2 < segs; s2++) {
            x += rand(-26, 26); y += rand(8, 30);
            c.lineTo(x, y);
          }
          c.stroke();
          if (crackStage >= 2) { // 果汁がにじむ
            c.fillStyle = 'rgba(255,205,60,0.85)';
            c.beginPath(); c.arc(x, y, 3 + crackStage * 1.6, 0, Math.PI * 2); c.fill();
          }
        }
      }
      var tex = new THREE.CanvasTexture(cv);
      return tex;
    }
    var mikanTextures = [mikanTexture(0), mikanTexture(1), mikanTexture(2), mikanTexture(3)];
    var mikanMat = new THREE.MeshLambertMaterial({ map: mikanTextures[0] });
    var mikanGroup = new THREE.Group();
    scene.add(mikanGroup);
    var mikan = new THREE.Mesh(new THREE.SphereGeometry(MIKAN_R, 24, 18), mikanMat);
    mikan.scale.y = 0.92;
    mikanGroup.add(mikan);
    // ヘタ（出っ張り）と葉っぱ。ミカンと一緒に回転する
    var calyx = new THREE.Mesh(new THREE.ConeGeometry(0.17, 0.12, 10),
      new THREE.MeshLambertMaterial({ color: 0x3d7a2e }));
    calyx.position.y = MIKAN_R * 0.9;
    mikanGroup.add(calyx);
    var stem = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.065, 0.34, 7),
      new THREE.MeshLambertMaterial({ color: 0x5d7a2a }));
    stem.position.y = MIKAN_R * 0.92 + 0.15;
    stem.rotation.z = 0.18;
    mikanGroup.add(stem);
    var leaf = new THREE.Mesh(new THREE.CircleGeometry(0.26, 10),
      new THREE.MeshLambertMaterial({ color: 0x2e8b3a, side: THREE.DoubleSide }));
    leaf.scale.set(1, 0.55, 1);
    leaf.position.set(0.2, MIKAN_R * 0.98 + 0.1, 0);
    leaf.rotation.set(-0.7, 0.4, 0.3);
    mikanGroup.add(leaf);

    var kagami = new THREE.Group();
    (function buildKagami() {
      var mochiMat = new THREE.MeshLambertMaterial({ color: 0xfffaf0 });
      var lower = new THREE.Mesh(new THREE.SphereGeometry(1.45, 26, 18), mochiMat);
      lower.scale.y = 0.52; lower.position.y = 0.72;
      var upper = new THREE.Mesh(new THREE.SphereGeometry(1.0, 26, 18), mochiMat);
      upper.scale.y = 0.55; upper.position.y = 1.42;
      var dai = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.32, 3.4),
        new THREE.MeshLambertMaterial({ color: 0x8a5a2b }));
      dai.position.y = 0.16;
      var daiTop = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.16, 2.9),
        new THREE.MeshLambertMaterial({ color: 0xa06a35 }));
      daiTop.position.y = 0.4;
      kagami.add(dai); kagami.add(daiTop); kagami.add(lower); kagami.add(upper);
      kagami.scale.set(0.78, 0.78, 0.78);
      kagami.position.y = 0.36; // 床の間の板の上に置く
      scene.add(kagami);
    })();
    var TEE_POS = new THREE.Vector3(0, 2.19, 0);

    // ---------- 和室の床の間（鏡餅のある場所） ----------
    (function buildTokonoma() {
      var wallMat = new THREE.MeshLambertMaterial({ color: 0xe8dcc4 });
      var woodMat = new THREE.MeshLambertMaterial({ color: 0x6b4a2a });
      var darkWoodMat = new THREE.MeshLambertMaterial({ color: 0x4a3220 });

      // 床の間の奥の壁（掛け軸はここにかける）と左右の壁
      var backWall = new THREE.Mesh(new THREE.BoxGeometry(9.4, 10, 0.4),
        new THREE.MeshLambertMaterial({ color: 0xdfd2b2 }));
      backWall.position.set(0, 5, -4.8);
      scene.add(backWall);
      fadeMeshes.push({ minX: -4.7, maxX: 4.7, minY: 0, maxY: 10, minZ: -5.0, maxZ: -4.6, mesh: backWall });
      [-4.5, 4.5].forEach(function (x) {
        var sideWall = new THREE.Mesh(new THREE.BoxGeometry(0.4, 10, 5.6),
          new THREE.MeshLambertMaterial({ color: 0xe8dcc4 }));
        sideWall.position.set(x, 5, -2.1);
        scene.add(sideWall);
        fadeMeshes.push({
          minX: x - 0.2, maxX: x + 0.2, minY: 0, maxY: 10,
          minZ: -4.9, maxZ: 0.7, mesh: sideWall
        });
      });
      // 床の間の床（一段上がった板の間）
      var alcoveFloor = new THREE.Mesh(new THREE.BoxGeometry(9.4, 0.36, 5.6), woodMat);
      alcoveFloor.position.set(0, 0.18, -2.1);
      scene.add(alcoveFloor);
      // 床柱と鴨居
      [-4.15, 4.15].forEach(function (x) {
        var pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.34, 9.5, 10),
          new THREE.MeshLambertMaterial({ color: 0x4a3220 }));
        pillar.position.set(x, 4.75, 0.6);
        scene.add(pillar);
        fadeMeshes.push({
          minX: x - 0.34, maxX: x + 0.34, minY: 0, maxY: 9.5,
          minZ: 0.26, maxZ: 0.94, mesh: pillar
        });
      });
      var lintel = new THREE.Mesh(new THREE.BoxGeometry(9.4, 0.5, 0.6), darkWoodMat);
      lintel.position.set(0, 8.9, 0.6);
      scene.add(lintel);

      // 掛け軸「迎春」
      var scrollCv = document.createElement('canvas');
      scrollCv.width = 256; scrollCv.height = 640;
      var sc2 = scrollCv.getContext('2d');
      sc2.fillStyle = '#f7f1de'; sc2.fillRect(0, 0, 256, 640);
      sc2.fillStyle = '#a8b89a'; sc2.fillRect(0, 0, 256, 70); sc2.fillRect(0, 570, 256, 70);
      sc2.strokeStyle = '#7a8a6a'; sc2.lineWidth = 6;
      sc2.strokeRect(18, 88, 220, 464);
      sc2.fillStyle = '#2e2a24';
      sc2.font = '900 150px serif';
      sc2.textAlign = 'center';
      sc2.fillText('迎', 128, 270);
      sc2.fillText('春', 128, 450);
      // ミカンの落款
      sc2.fillStyle = '#ff7b00';
      sc2.beginPath(); sc2.arc(196, 510, 26, 0, Math.PI * 2); sc2.fill();
      sc2.fillStyle = '#2e8b3a';
      sc2.beginPath(); sc2.ellipse(210, 486, 16, 8, -0.5, 0, Math.PI * 2); sc2.fill();
      var scroll = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 4.75),
        new THREE.MeshLambertMaterial({ map: new THREE.CanvasTexture(scrollCv) }));
      scroll.position.set(-2.6, 5.2, -4.55); // 奥の壁にかける
      scene.add(scroll);
      var scrollTop = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.2, 8), darkWoodMat);
      scrollTop.rotation.z = Math.PI / 2;
      scrollTop.position.set(-2.6, 7.62, -4.5);
      scene.add(scrollTop);
      var scrollRod = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 2.2, 8), darkWoodMat);
      scrollRod.rotation.z = Math.PI / 2;
      scrollRod.position.set(-2.6, 2.78, -4.5);
      scene.add(scrollRod);

      // 花瓶と松の枝（床の間の右側）
      var vase = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.5, 1.25, 12),
        new THREE.MeshLambertMaterial({ color: 0x3a5a7a }));
      vase.position.set(2.6, 0.98, -3.6);
      scene.add(vase);
      for (var bi = 0; bi < 5; bi++) {
        var branch = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.06, 2.3, 6), darkWoodMat);
        branch.position.set(2.6 + (bi - 2) * 0.24, 2.5, -3.6);
        branch.rotation.z = (bi - 2) * 0.34;
        scene.add(branch);
        var pineBall = new THREE.Mesh(new THREE.SphereGeometry(0.42, 10, 8),
          new THREE.MeshLambertMaterial({ color: 0x2e6b34 }));
        pineBall.position.set(2.6 + (bi - 2) * 0.72, 3.55 - Math.abs(bi - 2) * 0.22, -3.6);
        pineBall.scale.y = 0.75;
        scene.add(pineBall);
      }

      // 畳（床の間の手前、庭へ続く）
      var tatamiMat = new THREE.MeshLambertMaterial({ color: 0xc9bd8a });
      var tatamiEdgeMat = new THREE.MeshLambertMaterial({ color: 0x3d5a3a });
      for (var tx = -1; tx <= 1; tx++) {
        for (var tz = 0; tz < 2; tz++) {
          var tatami = new THREE.Mesh(new THREE.BoxGeometry(3.9, 0.14, 2.6), tatamiMat);
          tatami.position.set(tx * 4.05, 0.07, 2.4 + tz * 2.75);
          scene.add(tatami);
          var edge = new THREE.Mesh(new THREE.BoxGeometry(3.98, 0.15, 0.18), tatamiEdgeMat);
          edge.position.set(tx * 4.05, 0.07, 2.4 + tz * 2.75 - 1.3);
          scene.add(edge);
        }
      }
      // 障子（左右に開け放たれている）
      [-7.6, 7.6].forEach(function (x) {
        var shoji = new THREE.Group();
        var paper = new THREE.Mesh(new THREE.BoxGeometry(0.12, 6.4, 3.4),
          new THREE.MeshLambertMaterial({ color: 0xfdf8ec }));
        paper.position.y = 3.2;
        shoji.add(paper);
        for (var gi = 0; gi <= 4; gi++) {
          var bar = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.09, 3.4), woodMat);
          bar.position.y = 0.4 + gi * 1.45;
          shoji.add(bar);
        }
        for (var gj = 0; gj <= 2; gj++) {
          var vbar = new THREE.Mesh(new THREE.BoxGeometry(0.16, 6.4, 0.09), woodMat);
          vbar.position.set(0, 3.2, -1.7 + gj * 1.7);
          shoji.add(vbar);
        }
        shoji.position.set(x, 0, 3.2);
        scene.add(shoji);
      });
    })();

    // 影（丸い影を地面に落とす）
    var blobShadow = new THREE.Mesh(new THREE.CircleGeometry(0.55, 20),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.3, depthWrite: false }));
    blobShadow.rotation.x = -Math.PI / 2;
    scene.add(blobShadow);

    // 羽子板（クラブの代わり）
    var clubPivot = new THREE.Group();
    clubPivot.position.set(0.95, 2.5, 0);
    (function buildHagoita() {
      // 羽子板の絵柄（ミカンと松と迎春）
      var cv = document.createElement('canvas');
      cv.width = 256; cv.height = 384;
      var c = cv.getContext('2d');
      c.fillStyle = '#fdf6e0'; c.fillRect(0, 0, 256, 384);
      c.strokeStyle = '#c73e1d'; c.lineWidth = 16; c.strokeRect(8, 8, 240, 368);
      c.strokeStyle = '#e8a13a'; c.lineWidth = 5; c.strokeRect(28, 28, 200, 328);
      // 松
      c.strokeStyle = '#2e6b34'; c.lineWidth = 7;
      for (var i = 0; i < 7; i++) {
        c.beginPath();
        c.moveTo(52, 320);
        c.quadraticCurveTo(40 + i * 8, 250, 30 + i * 16, 205 - Math.abs(i - 3) * 10);
        c.stroke();
      }
      // ミカン
      c.fillStyle = '#ff8500';
      c.beginPath(); c.arc(150, 150, 62, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#ffa53a';
      c.beginPath(); c.arc(128, 128, 26, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#2e8b3a';
      c.beginPath(); c.ellipse(178, 88, 34, 15, -0.5, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#5a3d24'; c.fillRect(144, 78, 11, 24);
      // 迎春
      c.fillStyle = '#2e2a24';
      c.font = '900 64px serif';
      c.textAlign = 'center';
      c.fillText('迎', 196, 268);
      c.fillText('春', 196, 338);
      var faceTex = new THREE.CanvasTexture(cv);
      var board = new THREE.Mesh(
        new THREE.CylinderGeometry(0.58, 0.58, 0.13, 24),
        [new THREE.MeshLambertMaterial({ color: 0x8a5a2b }),
         new THREE.MeshLambertMaterial({ map: faceTex }),
         new THREE.MeshLambertMaterial({ map: faceTex })]);
      board.rotation.x = Math.PI / 2;
      board.scale.set(0.88, 1, 1.5);
      board.position.y = -1.5;
      // 柄（赤い紐巻き）
      var handle = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.1, 1.25, 10),
        new THREE.MeshLambertMaterial({ color: 0xa8763e }));
      handle.position.y = -0.62;
      clubPivot.add(board); clubPivot.add(handle);
      for (var bi = 0; bi < 4; bi++) {
        var band = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.105, 0.09, 10),
          new THREE.MeshLambertMaterial({ color: 0xc73e1d }));
        band.position.y = -0.25 - bi * 0.24;
        clubPivot.add(band);
      }
      clubPivot.scale.set(0.82, 0.82, 0.82);
      clubPivot.rotation.order = 'YXZ'; // 向き（ヨー）のあとスイング（ピッチ）
      clubPivot.rotation.z = 0.32;
      scene.add(clubPivot);
    })();

    // 狙いの点線
    var aimDots = new THREE.Group();
    (function buildAimDots() {
      for (var i = 0; i < 9; i++) {
        var d = new THREE.Mesh(new THREE.SphereGeometry(0.11 - i * 0.006, 10, 8),
          new THREE.MeshBasicMaterial({ color: i % 2 ? 0xffffff : 0xff8c1a, transparent: true, opacity: 0.95 - i * 0.07 }));
        d.position.set(0, 0, 4 + i * 3);
        aimDots.add(d);
      }
      scene.add(aimDots);
    })();

    // 軌跡ライン
    var trailPoints = [];
    var trailLine = new THREE.Line(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xff8c1a, transparent: true, opacity: 0.75 }));
    trailLine.frustumCulled = false;
    scene.add(trailLine);

    // ---------- パーティクル（果汁） ----------
    var MAX_PARTICLES = 500;
    var pGeo = new THREE.BufferGeometry();
    var pPos = new Float32Array(MAX_PARTICLES * 3);
    var pCol = new Float32Array(MAX_PARTICLES * 3);
    pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
    pGeo.setAttribute('color', new THREE.BufferAttribute(pCol, 3));
    var juiceSprite = (function () {
      var cv = document.createElement('canvas');
      cv.width = 64; cv.height = 64;
      var c = cv.getContext('2d');
      var g = c.createRadialGradient(32, 32, 4, 32, 32, 30);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.7, 'rgba(255,255,255,0.9)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      c.fillStyle = g;
      c.beginPath(); c.arc(32, 32, 30, 0, Math.PI * 2); c.fill();
      return new THREE.CanvasTexture(cv);
    })();
    var points = new THREE.Points(pGeo, new THREE.PointsMaterial({
      size: 0.26, vertexColors: true, transparent: true, opacity: 0.95,
      depthWrite: false, map: juiceSprite, alphaTest: 0.05
    }));
    points.frustumCulled = false;
    scene.add(points);
    var particles = []; // {x,y,z,vx,vy,vz,life,maxLife,r,g,b,stick}
    function spawnParticles(origin, count, speed, spreadY, colors, life) {
      for (var i = 0; i < count; i++) {
        if (particles.length >= MAX_PARTICLES) break;
        var th = Math.random() * Math.PI * 2;
        var sp = speed * rand(0.25, 1);
        var col = colors[Math.floor(Math.random() * colors.length)];
        particles.push({
          x: origin.x, y: origin.y, z: origin.z,
          vx: Math.cos(th) * sp * rand(0.3, 1),
          vy: rand(0.2, 1) * spreadY,
          vz: Math.sin(th) * sp * rand(0.3, 1),
          life: 0, maxLife: life * rand(0.6, 1.15),
          r: col[0], g: col[1], b: col[2]
        });
      }
    }
    var JUICE_COLORS = [[1, 0.55, 0.05], [1, 0.72, 0.15], [1, 0.85, 0.3], [0.96, 0.42, 0.02]];
    function updateParticles(dt) {
      var n = 0;
      for (var i = particles.length - 1; i >= 0; i--) {
        var p = particles[i];
        p.life += dt;
        if (p.life >= p.maxLife) { particles.splice(i, 1); continue; }
        p.vy -= GRAVITY * 0.85 * dt;
        p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
        var gh = groundHeight(p.x, p.z) + 0.05;
        if (p.y < gh) { p.y = gh; p.vx *= 0.6; p.vz *= 0.6; p.vy = 0; }
      }
      for (var j = 0; j < particles.length; j++) {
        var q = particles[j];
        pPos[n * 3] = q.x; pPos[n * 3 + 1] = q.y; pPos[n * 3 + 2] = q.z;
        var fade = 1 - q.life / q.maxLife;
        pCol[n * 3] = q.r; pCol[n * 3 + 1] = q.g; pCol[n * 3 + 2] = q.b;
        n++;
      }
      pGeo.setDrawRange(0, n);
      pGeo.attributes.position.needsUpdate = true;
      pGeo.attributes.color.needsUpdate = true;
    }

    // 皮の破片
    var peels = [];
    function spawnPeels(origin) {
      for (var i = 0; i < 16; i++) {
        var mat = new THREE.MeshLambertMaterial({
          color: i % 3 === 0 ? 0xfff3d6 : 0xff7b00, side: THREE.DoubleSide
        });
        var mesh = new THREE.Mesh(new THREE.SphereGeometry(MIKAN_R, 8, 5, 0, rand(0.7, 1.6), 0, rand(0.7, 1.4)), mat);
        mesh.position.copy(origin);
        scene.add(mesh);
        peels.push({
          mesh: mesh,
          vx: rand(-4.5, 4.5), vy: rand(2.5, 7.5), vz: rand(-4.5, 4.5),
          rx: rand(-7, 7), rz: rand(-7, 7), life: 0
        });
      }
    }
    function updatePeels(dt) {
      for (var i = peels.length - 1; i >= 0; i--) {
        var p = peels[i];
        p.life += dt;
        p.vy -= GRAVITY * dt;
        p.mesh.position.x += p.vx * dt;
        p.mesh.position.y += p.vy * dt;
        p.mesh.position.z += p.vz * dt;
        p.mesh.rotation.x += p.rx * dt;
        p.mesh.rotation.z += p.rz * dt;
        var gh = groundHeight(p.mesh.position.x, p.mesh.position.z) + 0.08;
        if (p.mesh.position.y < gh) {
          p.mesh.position.y = gh;
          p.vy *= -0.3; p.vx *= 0.6; p.vz *= 0.6; p.rx *= 0.5; p.rz *= 0.5;
        }
        if (p.life > 3.2) {
          scene.remove(p.mesh);
          p.mesh.geometry.dispose(); p.mesh.material.dispose();
          peels.splice(i, 1);
        }
      }
    }
    function clearPeels() {
      peels.forEach(function (p) {
        scene.remove(p.mesh);
        p.mesh.geometry.dispose(); p.mesh.material.dispose();
      });
      peels = [];
    }

    // ---------- ゲーム状態 ----------
    var state = 'title'; // title / aim / charging / swing / flight / burst / shotResult / final
    var ballIndex = 0;               // 0..2
    var results = [];                // {distance, carry, burst}
    var aimDeg = 0;
    function wrapAim(deg) {
      deg = deg % 360;
      if (deg > 180) deg -= 360;
      if (deg < -180) deg += 360;
      return deg;
    }
    function aimDir() {
      var r = aimDeg * Math.PI / 180;
      return new THREE.Vector3(-Math.sin(r), 0, Math.cos(r));
    }
    function placeClub() {
      var dir = aimDir();
      var right = new THREE.Vector3(-dir.z, 0, -dir.x); // 画面の右側
      clubPivot.position.set(
        ball.pos.x + right.x * 0.72,
        ball.pos.y + 0.95,
        ball.pos.z + right.z * 0.72);
      clubPivot.rotation.y = -aimDeg * Math.PI / 180;
    }
    var elevDeg = 25; // 射角
    var power = 0;
    var chargeStartTime = 0;
    var burstThreshold = 95;
    var burstBase = 95; // このミカンの素の破裂ライン（傷むほど下がる）
    var wind = { x: 0, z: 0, speed: 0, angleDeg: 0 };
    var ball = {
      pos: new THREE.Vector3(), vel: new THREE.Vector3(),
      rolling: false, carry: null, flightTime: 0, restTime: 0, shotPower: 0,
      stemBumpCooldown: 0, hopT: 0
    };
    var swingT = 0, swingPower = 0, launched = false;
    var burstT = 0;
    var camShake = 0;
    var crackStage = -1;
    var damage = 0; // ミカンの傷み。球をまたいで蓄積し、治らない（破裂したら新しいミカン）
    function dangerStart() { return Math.max(58, DANGER_START - damage * 0.26); } // 傷むほど赤ゾーンが大きく広がる
    function baseCrackStage() {
      return damage >= 42 ? 3 : damage >= 24 ? 2 : damage >= 10 ? 1 : 0;
    }
    function conditionLabel() {
      if (damage >= 42) return 'ボロボロ💦';
      if (damage >= 24) return 'ヒビだらけ';
      if (damage >= 10) return '少しヒビ';
      if (damage > 0) return 'ほぼ無傷';
      return 'きれい✨';
    }
    var crackleTimer = 0;
    var msgTimer = null;

    var shotStartPos = TEE_POS.clone(); // このショットの開始位置
    var reached = 0; // スタートからの到達距離（スコア）
    function totalDistance() { return reached; }
    function fmtSigned(v) {
      var n = Math.trunc(v);
      return (n < 0 ? '−' : '＋') + Math.abs(n) + 'm';
    }
    function updateHud() {
      var icons = '';
      for (var i = 0; i < BALLS_PER_GAME; i++) {
        if (i < results.length) icons += results[i].burst ? '💥' : '🍊';
        else if (i === ballIndex && state !== 'title') icons += '🟠';
        else icons += '⚪';
      }
      ballsEl.innerHTML = icons + '<br>現在地 ' + Math.floor(reached) + 'm' +
        '<br>🍊状態 ' + conditionLabel();
      windTextEl.textContent = '射角 ' + Math.round(elevDeg) + '°';
      windArrowEl.textContent = '↗';
      windArrowEl.style.transform = 'rotate(' + (-elevDeg * 0.7) + 'deg)';
      windArrowEl.style.opacity = '1';
    }
    function showMsg(text, ms) {
      msgEl.textContent = text;
      msgEl.style.opacity = '1';
      if (msgTimer) clearTimeout(msgTimer);
      msgTimer = setTimeout(function () { msgEl.style.opacity = '0'; }, ms || 1400);
    }
    function setPowerMeter(p) {
      meterFill.style.width = clamp(p, 0, 100) + '%';
      meterDanger.style.left = dangerStart() + '%';
      meterNum.textContent = 'パワー ' + Math.floor(p) + (p >= dangerStart() ? ' ⚠️' : '');
      meterNum.style.color = p >= dangerStart() ? '#ffe082' : '#fff';
    }
    function setCrackStage(stage) {
      if (stage === crackStage) return;
      crackStage = stage;
      mikanMat.map = mikanTextures[stage];
      mikanMat.needsUpdate = true;
    }

    function newWind() {
      var angle = 0;
      var speed = 0; // 室内なので風はない
      wind = {
        x: Math.sin(angle) * speed,
        z: Math.cos(angle) * speed,
        speed: speed,
        angleDeg: -angle * 180 / Math.PI // 画面の右は-X方向
      };
    }

    function resetBallToTee() {
      shotStartPos.copy(TEE_POS);
      ball.pos.copy(shotStartPos);
      ball.vel.set(0, 0, 0);
      ball.rolling = false;
      ball.carry = null;
      ball.flightTime = 0;
      ball.restTime = 0;
      ball.stemBumpCooldown = 0;
      ball.hopT = 0;
      mikanGroup.visible = true;
      mikanGroup.position.copy(ball.pos);
      mikanGroup.quaternion.identity();
      mikanGroup.scale.set(1, 1, 1);
      setCrackStage(baseCrackStage()); // 傷みは治らない
      trailPoints = [];
      trailLine.geometry.dispose();
      trailLine.geometry = new THREE.BufferGeometry();
      particles = [];
      clearPeels();
      power = 0;
      setPowerMeter(0);
      aimDeg = 0;
      elevDeg = 25;
      // 傷んでいるほど弱いパワーでも破裂する
      burstThreshold = burstBase - damage * 0.16;
      clubPivot.visible = true;
      clubPivot.rotation.x = 0.12;
      placeClub();
    }

    // 止まった場所から次のショットを打つ（ミカンはそのまま、傷みもそのまま）
    function setupNextShot() {
      shotStartPos.copy(ball.pos);
      ball.vel.set(0, 0, 0);
      ball.rolling = false;
      ball.carry = null;
      ball.flightTime = 0;
      ball.restTime = 0;
      ball.stemBumpCooldown = 0;
      ball.hopT = 0;
      trailPoints = [];
      trailLine.geometry.dispose();
      trailLine.geometry = new THREE.BufferGeometry();
      particles = [];
      power = 0;
      setPowerMeter(0);
      aimDeg = 0;
      elevDeg = 25;
      burstThreshold = burstBase - damage * 0.16;
      clubPivot.visible = true;
      clubPivot.rotation.x = 0.12;
      placeClub();
      newWind();
      state = 'aim';
      bottomEl.style.display = 'block';
      hitBtn.disabled = false;
      hintEl.textContent = 'ここから' + (ballIndex + 1) + '打目！向きと射角を決めて「打つ」長押し！';
      aimLabel.textContent = '◀ 狙い ▶';
      liveEl.style.opacity = '0';
      updateHud();
    }

    function setupShot() {
      buildTerrain();
      newWind();
      resetBallToTee();
      state = 'aim';
      bottomEl.style.display = 'block';
      hitBtn.disabled = false;
      hintEl.textContent = '向きと射角を決めて「打つ」長押し！';
      aimLabel.textContent = '◀ 狙い ▶';
      liveEl.style.opacity = '0';
      updateHud();
      snapCameraToTee();
    }

    function startGamePlay() {
      scoreSent = false;
      ballIndex = 0;
      results = [];
      damage = 0;
      reached = 0;
      burstBase = rand(BURST_MIN, BURST_MAX);
      $('mld-title-overlay').style.display = 'none';
      $('mld-result-overlay').style.display = 'none';
      setupShot();
      showMsg('1打目！', 1100);
    }

    // ---------- ショット ----------
    function beginCharge() {
      if (state !== 'aim') return;
      Sound.init();
      state = 'charging';
      chargeStartTime = performance.now();
      power = 0;
      Sound.chargeStart();
      hintEl.textContent = '離すとショット！ 強く殴りすぎると破裂⚠️';
    }
    function releaseCharge() {
      if (state !== 'charging') return;
      if (power < 8) { // うっかりタップでは打たない
        cancelCharge();
        hintEl.textContent = '「打つ」を長押しで溜めてね！';
        return;
      }
      Sound.chargeStop();
      swingPower = power;
      state = 'swing';
      swingT = 0;
      launched = false;
      hitBtn.disabled = true;
      Sound.swing();
    }
    function cancelCharge() {
      if (state !== 'charging') return;
      Sound.chargeStop();
      state = 'aim';
      power = 0;
      setPowerMeter(0);
      setCrackStage(baseCrackStage());
      hintEl.textContent = '向きと射角を決めて「打つ」長押し！';
    }
    function doBurst() {
      Sound.chargeStop();
      state = 'burst';
      burstT = 0;
      hitBtn.disabled = true;
      mikanGroup.visible = false;
      spawnParticles(shotStartPos, 300, 7.5, 8.5, JUICE_COLORS, 2.4);
      spawnPeels(shotStartPos);
      camShake = 0.55;
      Sound.burst();
      showMsg('💥 破裂！', 1600);
      hintEl.textContent = '強く殴りすぎた…！';
      // 破裂したらそこで終了。到達していた地点が記録になる
      results.push({ gain: 0, reached: reached, burst: true, damageAfter: damage });
      updateHud();
    }
    function launchBall() {
      var v = 3.5 + swingPower * 0.115;
      var elev = elevDeg * Math.PI / 180;
      var aim = aimDeg * Math.PI / 180;
      ball.pos.copy(shotStartPos);
      ball.vel.set(
        -Math.sin(aim) * Math.cos(elev) * v,
        Math.sin(elev) * v,
        Math.cos(aim) * Math.cos(elev) * v
      );
      ball.rolling = false;
      ball.carry = null;
      ball.flightTime = 0;
      ball.restTime = 0;
      ball.shotPower = swingPower;
      state = 'flight';
      liveEl.style.opacity = '1';
      hintEl.textContent = swingPower >= dangerStart() ? 'ギリギリを攻めた…！' : '';
      Sound.hit(swingPower);
      spawnParticles(shotStartPos, 26, 2.2, 2.6, JUICE_COLORS, 0.8);
      if (swingPower >= 88) showMsg('攻めた！', 900);
    }

    function finishShot() {
      var dist = distFromStart(ball.pos);
      var carry = ball.carry === null ? dist : ball.carry;
      var gain = dist - distFromStart(shotStartPos);
      reached = dist;
      // 傷みは殴った瞬間と家具への衝突で入っている（治らない）
      results.push({
        gain: gain, reached: dist, carryGain: carry - distFromStart(shotStartPos),
        burst: false, damageAfter: damage
      });
      setCrackStage(baseCrackStage());
      updateHud();
      state = 'shotResult';
      liveEl.style.opacity = '0';
      showShotResult();
    }

    function showShotResult() {
      var r = results[results.length - 1];
      var isLast = r.burst || results.length >= BALLS_PER_GAME;
      var html;
      if (r.burst) {
        html = '<div class="mld-result-num">💥 破裂！</div>' +
          '<div class="mld-result-detail">' + results.length + '打目でミカンが破裂してしまった…<br>' +
          '到達地点 ' + Math.floor(r.reached) + 'm が記録になる</div>';
      } else {
        html = '<div class="mld-result-num">' + Math.floor(r.reached) + 'm</div>' +
          '<div class="mld-result-detail">' + results.length + '打目 ' + fmtSigned(r.gain) +
          '（着地まで ' + fmtSigned(r.carryGain) + ' ／ 転がり ' +
          fmtSigned(r.gain - r.carryGain) + '）</div>';
      }
      if (!isLast) {
        html += '<div class="mld-result-detail">🍊 ミカンの状態：' + conditionLabel() +
          '（傷むほど破裂しやすい）<br>止まった場所から' + (results.length + 1) + '打目！</div>';
      }
      html += '<button class="mld-big-btn" id="mld-next-btn">' +
        (isLast ? '結果を見る' : '次のショットへ') + '</button>';
      $('mld-result-card').innerHTML = html;
      bottomEl.style.display = 'none';
      $('mld-result-overlay').style.display = 'flex';
      $('mld-next-btn').addEventListener('click', function () {
        Sound.init(); Sound.click();
        $('mld-result-overlay').style.display = 'none';
        if (isLast) showFinal();
        else {
          ballIndex++;
          setupNextShot();
          showMsg((ballIndex + 1) + '打目！', 1100);
        }
      });
    }

    function showFinal() {
      state = 'final';
      var total = Math.floor(totalDistance());
      var rows = results.map(function (r, i) {
        return (i + 1) + '打目：' + (r.burst ? '💥 破裂' :
          fmtSigned(r.gain) + ' → ' + Math.floor(r.reached) + 'm地点');
      }).join('<br>');
      var comment;
      if (total >= 44) comment = '🏆 神業！家の果てまで届いた！';
      else if (total >= 39) comment = '🎉 すごい！ギリギリの達人！';
      else if (total >= 33) comment = '👏 ナイスショット！部屋を跨いだ！';
      else if (total >= 26) comment = '🍊 いい感じ。射角を変えてみよう';
      else if (total >= 15) comment = '🌱 安全運転。赤ゾーンを攻めてみよう';
      else if (results.some(function (r) { return r.burst; })) comment = '💥 早々に破裂…！次は少し控えめに';
      else comment = '🍊 家具に阻まれたね。射角と隙間を狙ってみよう';
      $('mld-result-card').innerHTML =
        '<div class="mld-sub" style="margin-bottom:2px">最終到達距離</div>' +
        '<div class="mld-result-num">' + total + 'm</div>' +
        '<div class="mld-score-rows">' + rows + '</div>' +
        '<div class="mld-comment">' + comment + '</div>' +
        '<button class="mld-big-btn" id="mld-again-btn">もう一度</button>' +
        '<button class="mld-big-btn mld-sub-btn" id="mld-end-btn">おしまい</button>';
      bottomEl.style.display = 'none';
      $('mld-result-overlay').style.display = 'flex';
      reportScore(total); // リザルト表示時にランキングへ送信
      Sound.fanfare();
      $('mld-again-btn').addEventListener('click', function () {
        Sound.init(); Sound.click();
        startGamePlay();
      });
      $('mld-end-btn').addEventListener('click', function () {
        Sound.init(); Sound.click();
        $('mld-result-overlay').style.display = 'none';
        $('mld-title-overlay').style.display = 'flex';
        state = 'title';
        ballIndex = 0;
        results = [];
        damage = 0;
        reached = 0;
        buildTerrain();
        newWind();
        resetBallToTee();
        updateHud();
        hintEl.textContent = '';
      });
    }

    // ---------- 物理 ----------
    var hitCooldown = 0;
    // 速いうちに何かにぶつかるほど傷む（家具・壁・天井・床で共通）
    function addImpactDamage(impact) {
      if (impact > 4) damage = Math.min(90, damage + (impact - 4) * 0.9);
    }
    function collideObstacles(dt) {
      var p = ball.pos, v = ball.vel, R = MIKAN_R * 0.92;
      hitCooldown -= dt;
      // 外壁と天井（家の内側の壁は obstacles 側で処理）
      if (p.x < ROOM.minX + R) { p.x = ROOM.minX + R; if (v.x < 0) { addImpactDamage(-v.x); v.x = -v.x * 0.45; } }
      if (p.x > ROOM.maxX - R) { p.x = ROOM.maxX - R; if (v.x > 0) { addImpactDamage(v.x); v.x = -v.x * 0.45; } }
      if (p.y > ROOM.ceiling - R) { p.y = ROOM.ceiling - R; if (v.y > 0) { addImpactDamage(v.y); v.y = -v.y * 0.4; } }
      if (p.z > ROOM.maxZ - R) { p.z = ROOM.maxZ - R; if (v.z > 0) { addImpactDamage(v.z); v.z = -v.z * 0.45; } }
      if (p.z < ROOM.minZ + R) { p.z = ROOM.minZ + R; if (v.z < 0) { addImpactDamage(-v.z); v.z = -v.z * 0.45; } }
      for (var i = 0; i < obstacles.length; i++) {
        var o = obstacles[i];
        if (o.disabled) continue;
        if (o.hitCd > 0) o.hitCd -= dt;
        if (p.x < o.minX - R || p.x > o.maxX + R ||
            p.y < o.minY - R || p.y > o.maxY + R ||
            p.z < o.minZ - R || p.z > o.maxZ + R) continue;
        if (o.breakable) {
          var hSpeed = Math.hypot(v.x, v.z);
          if (hSpeed > 3.0) {
            o.disabled = true;
            if (o.cellMesh) o.cellMesh.visible = false;
            v.x *= 0.55; v.z *= 0.55; // 破るのに勢いを使う
            Sound.thud(0.35);
            spawnParticles(p, 26, 2.2, 1.6, [0xf6ecd4, 0xffffff, 0xe8dcc4], 1.1);
            showMsg('障子を破った！', 1100);
            continue;
          }
        }
        // 一番浅い方向へ押し出す
        var dxl = p.x - (o.minX - R), dxr = (o.maxX + R) - p.x;
        var dyl = p.y - (o.minY - R), dyr = (o.maxY + R) - p.y;
        var dzl = p.z - (o.minZ - R), dzr = (o.maxZ + R) - p.z;
        var m = Math.min(dxl, dxr, dyl, dyr, dzl, dzr);
        var impact = 0;
        if (m === dyr) { // 上に乗る
          p.y = o.maxY + R;
          impact = Math.abs(v.y);
          if (v.y < 0) {
            if (Math.abs(v.y) > 2.6) { v.y = -v.y * 0.42; v.x *= 0.8; v.z *= 0.8; }
            else { ball.rolling = true; v.y = 0; v.x *= 0.85; v.z *= 0.85; }
          }
          if (ball.carry === null && !ball.rolling) ball.carry = distFromStart(p);
        } else if (m === dyl) {
          p.y = o.minY - R; impact = Math.abs(v.y);
          if (v.y > 0) v.y = -v.y * 0.4;
        } else if (m === dxl) {
          p.x = o.minX - R; impact = Math.abs(v.x);
          if (v.x > 0) v.x = -v.x * 0.45;
        } else if (m === dxr) {
          p.x = o.maxX + R; impact = Math.abs(v.x);
          if (v.x < 0) v.x = -v.x * 0.45;
        } else if (m === dzl) {
          p.z = o.minZ - R; impact = Math.abs(v.z);
          if (v.z > 0) v.z = -v.z * 0.45;
        } else {
          p.z = o.maxZ + R; impact = Math.abs(v.z);
          if (v.z < 0) v.z = -v.z * 0.45;
        }
        if (o.onHit && impact > 1.0 && !(o.hitCd > 0)) {
          o.hitCd = 0.45;
          o.onHit(impact, v.x, v.z);
        }
        if (impact > 2.2 && hitCooldown <= 0) {
          hitCooldown = 0.25;
          Sound.thud(impact * 0.02);
          spawnParticles(p, 10, 1.4, 1.4, JUICE_COLORS, 0.7);
          if (o.name) showMsg(o.name + 'に当たった！', 900);
          addImpactDamage(impact);
        }
      }
    }
    function stepBall(dt) {
      ball.flightTime += dt;
      var p = ball.pos, v = ball.vel;
      if (!ball.rolling) {
        var rvx = v.x - wind.x, rvy = v.y, rvz = v.z - wind.z;
        var sp = Math.sqrt(rvx * rvx + rvy * rvy + rvz * rvz);
        v.x += -DRAG_K * sp * rvx * dt;
        v.y += (-GRAVITY - DRAG_K * sp * rvy) * dt;
        v.z += -DRAG_K * sp * rvz * dt;
        p.x += v.x * dt; p.y += v.y * dt; p.z += v.z * dt;

        // 限界まで攻めたミカンは飛びながら果汁をこぼす
        if (ball.shotPower >= 88 && Math.random() < 0.55) {
          spawnParticles(p, 2, 0.4, 0.2, JUICE_COLORS, 0.7);
        }

        collideObstacles(dt);
        var gh = supportHeight(p.x, p.z, p.y) + MIKAN_R * 0.92;
        if (p.y <= gh && v.y < 0) {
          addImpactDamage(-v.y); // 床に速く落ちるほど傷む
          p.y = gh;
          if (ball.carry === null) {
            ball.carry = distFromStart(p);
            showMsg('着地 ' + Math.floor(distFromStart(p)) + 'm地点', 1000);
          }
          Sound.thud(Math.abs(v.y) * 0.02);
          spawnParticles(p, Math.min(24, 5 + Math.abs(v.y) * 1.8), 1.6, 1.5, JUICE_COLORS, 0.8);
          if (Math.abs(v.y) > 2.6) {
            v.y = -v.y * 0.42;
            v.x *= 0.8; v.z *= 0.8;
          } else {
            ball.rolling = true;
            v.y = 0;
            v.x *= 0.85; v.z *= 0.85;
          }
        }
      } else {
        // 転がり：畳の上（家具の上も転がる。端から落ちる）
        var speed = Math.hypot(v.x, v.z);
        var friction = 2.4;
        if (speed > 0) {
          var dec = Math.min(speed, friction * dt);
          v.x -= v.x / speed * dec;
          v.z -= v.z / speed * dec;
        }
        p.x += v.x * dt;
        p.z += v.z * dt;
        // ヘタの出っ張りが地面に当たると、ぽこっと跳ねて少し減速する
        ball.stemBumpCooldown -= dt;
        var stemDir = new THREE.Vector3(0, 1, 0).applyQuaternion(mikanGroup.quaternion);
        var rollSpeed = Math.hypot(v.x, v.z);
        if (stemDir.y < -0.78 && rollSpeed > 2.2 && ball.stemBumpCooldown <= 0) {
          ball.stemBumpCooldown = 0.55;
          ball.hopT = 0.22;
          v.x *= 0.985; v.z *= 0.985;
          Sound.thud(0.05);
          spawnParticles(p, 4, 0.9, 1.1, JUICE_COLORS, 0.5);
        }
        var hop = 0;
        if (ball.hopT > 0) {
          ball.hopT -= dt;
          hop = Math.sin(clamp(ball.hopT / 0.22, 0, 1) * Math.PI) * 0.13;
        }
        var sup = supportHeight(p.x, p.z, p.y);
        if (sup + MIKAN_R * 0.92 < p.y - 0.35) {
          ball.rolling = false; // 家具の端から落ちる
          v.y = 0;
        } else {
          p.y = sup + MIKAN_R * 0.92 + hop;
        }
        collideObstacles(dt);
        if (ball.rolling && Math.hypot(v.x, v.z) < 0.45) {
          ball.restTime += dt;
          if (ball.restTime > 0.45) { finishShot(); return; }
        } else {
          ball.restTime = 0;
        }
      }
      // 家具の隙間にはまって小刻みに動き続ける場合の打ち切り
      if (!ball.stuckAnchor || ball.flightTime < dt * 1.5) {
        ball.stuckAnchor = p.clone();
        ball.stuckTime = 0;
      } else if (p.distanceTo(ball.stuckAnchor) > 0.4) {
        ball.stuckAnchor.copy(p);
        ball.stuckTime = 0;
      } else {
        ball.stuckTime += dt;
        if (ball.flightTime > 2 && ball.stuckTime > 1.6) { finishShot(); return; }
      }
      if (ball.flightTime > 20) { finishShot(); return; } // 念のための打ち切り

      mikanGroup.position.copy(p);
      // ヘタも葉っぱも一緒に回る。転がりは進行方向に対して正しく回転
      var hSpeed = Math.hypot(v.x, v.z);
      if (hSpeed > 0.05) {
        var axis = new THREE.Vector3(v.z / hSpeed, 0, -v.x / hSpeed);
        var spin = hSpeed * dt / MIKAN_R * (ball.rolling ? 1 : 0.55);
        var dq = new THREE.Quaternion().setFromAxisAngle(axis, spin);
        mikanGroup.quaternion.premultiply(dq);
      }

      liveEl.textContent = Math.floor(distFromStart(p)) + 'm';

      // 軌跡
      if (!ball.rolling && ball.flightTime % 0.06 < dt) {
        trailPoints.push(p.clone());
        if (trailPoints.length > 400) trailPoints.shift();
        trailLine.geometry.dispose();
        trailLine.geometry = new THREE.BufferGeometry().setFromPoints(trailPoints);
      }
    }

    // ---------- カメラ ----------
    var camDir = new THREE.Vector3(0, 0, 1); // カメラが向いている水平方向
    var camPos = new THREE.Vector3(0, 5.4, -13);
    var camLook = new THREE.Vector3(0, 2, 30);
    function snapCameraToTee() {
      camPos.set(0, 5.0, -9.5);
      camLook.set(0, 2, 24);
      camera.position.copy(camPos);
      camera.lookAt(camLook);
    }
    // 線分が箱（家具の当たり判定）と交わるか
    function segmentHitsBox(a, b, o) {
      var pad = 0.75; // カメラが壁のすぐ裏にいる場合も塞いでいるとみなす
      var tmin = 0, tmax = 1;
      var axes = [
        [a.x, b.x - a.x, o.minX - pad, o.maxX + pad],
        [a.y, b.y - a.y, o.minY - pad, o.maxY + pad],
        [a.z, b.z - a.z, o.minZ - pad, o.maxZ + pad]
      ];
      for (var i = 0; i < 3; i++) {
        var start = axes[i][0], dir = axes[i][1], lo = axes[i][2], hi = axes[i][3];
        if (Math.abs(dir) < 1e-9) {
          if (start < lo || start > hi) return false;
        } else {
          var t1 = (lo - start) / dir, t2 = (hi - start) / dir;
          if (t1 > t2) { var tmp = t1; t1 = t2; t2 = tmp; }
          if (t1 > tmin) tmin = t1;
          if (t2 < tmax) tmax = t2;
          if (tmin > tmax) return false;
        }
      }
      return tmax > 0.005 && tmin < 0.995;
    }
    // カメラの視線を塞ぐ家具だけ半透明にして、ミカンを見失わないようにする
    function fadeBlockingObstacles() {
      var list = obstacles.concat(fadeMeshes);
      for (var i = 0; i < list.length; i++) {
        var o = list[i];
        if (!o.mesh || !o.mesh.material) continue;
        var bp = ball.pos;
        var supporting = bp.x >= o.minX && bp.x <= o.maxX &&
          bp.z >= o.minZ && bp.z <= o.maxZ && bp.y >= o.maxY;
        var blocking = !supporting && segmentHitsBox(camPos, bp, o);
        var mat = o.mesh.material;
        if (blocking) {
          mat.transparent = true;
          mat.opacity = 0.22;
          mat.depthWrite = false;
        } else if (mat.opacity !== 1) {
          mat.transparent = false;
          mat.opacity = 1;
          mat.depthWrite = true;
        }
      }
    }
    function updateCamera(dt, time) {
      var targetPos, targetLook, stiff = 3.2;
      if (state === 'title') {
        targetPos = new THREE.Vector3(Math.sin(time * 0.14) * 3.4, 5.2, -9.5);
        targetLook = new THREE.Vector3(0, 2.2, 26);
        stiff = 1.2;
      } else if (state === 'flight' || state === 'shotResult' || state === 'final') {
        var p = ball.pos;
        var back = ball.rolling ? 7.5 : 9.5;
        var height = ball.rolling ? 3.4 : 4.4;
        // 進んでいる方向の後ろから追う
        var hv = Math.hypot(ball.vel.x, ball.vel.z);
        if (hv > 0.6) {
          camDir.x += (ball.vel.x / hv - camDir.x) * Math.min(1, dt * 2.2);
          camDir.z += (ball.vel.z / hv - camDir.z) * Math.min(1, dt * 2.2);
          var cl = Math.hypot(camDir.x, camDir.z) || 1;
          camDir.x /= cl; camDir.z /= cl;
        }
        targetPos = new THREE.Vector3(
          p.x - camDir.x * back, p.y + height, p.z - camDir.z * back);
        targetLook = new THREE.Vector3(
          p.x + camDir.x * 9, p.y + 0.4, p.z + camDir.z * 9);
        stiff = state === 'flight' ? 4.2 : 2.0;
      } else {
        // 狙っている方向の真後ろに回り込む
        var dir = aimDir();
        camDir.copy(dir);
        var bp = ball.pos;
        targetPos = new THREE.Vector3(
          bp.x - dir.x * 7, bp.y + 2.4, bp.z - dir.z * 7);
        targetLook = new THREE.Vector3(
          bp.x + dir.x * 11, bp.y + 0.2, bp.z + dir.z * 11);
        stiff = 5.2;
        placeClub();
      }
      var t = 1 - Math.exp(-stiff * dt);
      camPos.lerp(targetPos, t);
      camLook.lerp(targetLook, t);
      camPos.x = clamp(camPos.x, ROOM.minX + 1.1, ROOM.maxX - 1.1);
      camPos.y = clamp(camPos.y, 1.2, ROOM.ceiling - 1.1);
      camPos.z = clamp(camPos.z, ROOM.minZ + 1.0, ROOM.maxZ - 1.1);
      camera.position.copy(camPos);
      fadeBlockingObstacles();
      if (camShake > 0.003) {
        camera.position.x += rand(-1, 1) * camShake * 0.35;
        camera.position.y += rand(-1, 1) * camShake * 0.35;
        camShake *= Math.exp(-5.5 * dt);
      }
      camera.lookAt(camLook);
    }

    // ダブルタップで画面が拡大しないようにする
    var lastTapEnd = 0;
    document.addEventListener('touchend', function (e) {
      var now = Date.now();
      if (now - lastTapEnd < 350) e.preventDefault();
      lastTapEnd = now;
    }, { passive: false });
    document.addEventListener('gesturestart', function (e) { e.preventDefault(); });
    document.addEventListener('dblclick', function (e) { e.preventDefault(); });

    // ---------- 入力 ----------
    var aimPointer = null, aimStartX = 0, aimStartY = 0, aimStartDeg = 0, aimStartElev = 25;
    var chargePointer = null, chargeStartX = 0, chargeStartDeg = 0;

    document.getElementById('mld-root').addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return; // ボタン上では狙いドラッグにしない
      Sound.init();
      if (state !== 'aim') return;
      aimPointer = e.pointerId;
      aimStartX = e.clientX;
      aimStartY = e.clientY;
      aimStartDeg = aimDeg;
      aimStartElev = elevDeg;
    });
    window.addEventListener('pointermove', function (e) {
      if (e.pointerId === aimPointer && state === 'aim') {
        aimDeg = wrapAim(aimStartDeg + (e.clientX - aimStartX) * 0.35);
        elevDeg = clamp(aimStartElev - (e.clientY - aimStartY) * 0.16, ELEV_MIN, ELEV_MAX);
        updateHud();
      }
    });
    function endAimPointer(e) {
      if (e.pointerId === aimPointer) aimPointer = null;
    }
    window.addEventListener('pointerup', endAimPointer);
    window.addEventListener('pointercancel', endAimPointer);

    hitBtn.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      Sound.init();
      if (state !== 'aim') return;
      chargePointer = e.pointerId;
      chargeStartX = e.clientX;
      chargeStartDeg = aimDeg;
      try { hitBtn.setPointerCapture(e.pointerId); } catch (err) {}
      beginCharge();
    });
    hitBtn.addEventListener('pointerup', function (e) {
      if (e.pointerId !== chargePointer) return;
      chargePointer = null;
      releaseCharge();
    });
    hitBtn.addEventListener('pointercancel', function (e) {
      if (e.pointerId !== chargePointer) return;
      chargePointer = null;
      cancelCharge();
    });
    hitBtn.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    $('mld-start-btn').addEventListener('click', function () {
      Sound.init(); Sound.click();
      startGamePlay();
    });
    $('mld-mute').addEventListener('click', function () {
      Sound.init();
      Sound.muted = !Sound.muted;
      if (Sound.muted) Sound.chargeStop();
      this.textContent = Sound.muted ? '🔇' : '🔊';
    });

    // ---------- メインループ ----------
    buildTerrain();
    newWind();
    resetBallToTee();
    updateHud();
    hintEl.textContent = '';
    snapCameraToTee();

    var lastTime = performance.now();
    function frame(now) {
      requestAnimationFrame(frame);
      var dt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;
      var time = now / 1000;


      if (state === 'aim' || state === 'charging') {
        // 狙いの点線
        aimDots.visible = true;
        aimDots.position.set(ball.pos.x, 0, ball.pos.z);
        aimDots.rotation.y = -aimDeg * Math.PI / 180;
        aimDots.children.forEach(function (d, i) {
          var wz = 1.6 + i * 1.15;
          d.position.z = wz;
          d.position.y = ball.pos.y + Math.tan(elevDeg * Math.PI / 180) * wz +
            Math.sin(time * 4 - i * 0.7) * 0.05;
        });
        var aimAbs = Math.abs(aimDeg);
        aimLabel.textContent = '狙い ' + (aimAbs < 1 ? 'まっすぐ' :
          aimAbs > 179 ? '真後ろ' :
          (aimDeg > 0 ? '右 ' : '左 ') + aimAbs.toFixed(0) + '°') +
          ' ／ 射角 ' + Math.round(elevDeg) + '°';

        if (state === 'charging') {
          var elapsed = (now - chargeStartTime) / 1000;
          power = Math.min(100, Math.pow(elapsed / CHARGE_SECONDS, 1.15) * 100);
          setPowerMeter(power);
          Sound.chargeUpdate(power, dangerStart());
          // 溜めている間、ミカンは何も起きない。ヒビも破裂も、強く殴った時に入る
          mikanGroup.position.copy(shotStartPos);
          mikanGroup.scale.set(1, 1, 1);
          setCrackStage(baseCrackStage());
          // 危険ゾーンではクラブが震える（殴る側の予兆）
          var clubShake = power < dangerStart() ? 0 :
            Math.pow((power - dangerStart()) / Math.max(1, 100 - dangerStart()), 2) * 0.06;
          clubPivot.rotation.x = 0.12 + (power / 100) * 1.5 + rand(-1, 1) * clubShake;
          clubPivot.rotation.z = rand(-1, 1) * clubShake;
        } else {
          mikanGroup.position.copy(shotStartPos);
          mikanGroup.scale.set(1, 1, 1);
          setCrackStage(baseCrackStage());
          clubPivot.rotation.x = 0.12 + Math.sin(time * 1.8) * 0.05;
          clubPivot.rotation.z = 0;
        }
      } else {
        aimDots.visible = false;
      }

      if (state === 'swing') {
        swingT += dt;
        var st = swingT / 0.34;
        // バックスイング位置から一気に振り抜く
        var from = 0.12 + (swingPower / 100) * 1.5;
        clubPivot.rotation.x = lerp(from, -1.9, Math.min(1, st * st * 1.15));
        if (!launched && swingT >= 0.17) {
          launched = true;
          mikanGroup.scale.set(1, 1, 1);
          // 殴る強さが破裂ラインを超えていたら、打った瞬間に破裂する
          if (swingPower >= burstThreshold) doBurst();
          else {
            // 強く殴るほどヒビが入って傷む。次に殴る時は壊れやすくなる
            var wear = Math.max(0, (swingPower - 55) * 0.7); // 強く殴るほど大きく傷む（弱いショットは無傷）
            damage = Math.min(90, damage + wear);
            setCrackStage(baseCrackStage());
            launchBall();
          }
        }
      }

      if (state === 'flight') {
        // 物理は細かく刻んで安定させる
        var steps = Math.max(1, Math.ceil(dt / 0.008));
        var sdt = dt / steps;
        for (var si = 0; si < steps && state === 'flight'; si++) stepBall(sdt);
      }

      if (state === 'burst') {
        burstT += dt;
        if (burstT > 1.9) {
          state = 'shotResult';
          showShotResult();
        }
      }

      // 影
      if (mikanGroup.visible) {
        var mp = mikanGroup.position;
        var gh = supportHeight(mp.x, mp.z, mp.y);
        blobShadow.visible = true;
        blobShadow.position.set(mp.x, gh + 0.06, mp.z);
        var hAbove = Math.max(0, mp.y - gh);
        var ss = clamp(1.5 - hAbove * 0.02, 0.45, 1.5);
        blobShadow.scale.set(ss, ss, 1);
        blobShadow.material.opacity = clamp(0.34 - hAbove * 0.006, 0.08, 0.34);
      } else {
        blobShadow.visible = false;
      }

      updateParticles(dt);
      updatePeels(dt);
      updateDynamics(dt);
      updateCamera(dt, time);
      renderer.render(scene, camera);
    }
    requestAnimationFrame(frame);

    // 検証用フック（画面には出ない）
    window.__mikanLongDrive = {
      getState: function () { return state; },
      getResults: function () { return results.slice(); },
      getWind: function () { return { x: wind.x, z: wind.z, speed: wind.speed }; },
      getPower: function () { return power; },
      getDamage: function () { return damage; },
      getReached: function () { return reached; },
      getElev: function () { return elevDeg; },
      setElev: function (d) { elevDeg = clamp(d, ELEV_MIN, ELEV_MAX); updateHud(); },
      getAim: function () { return aimDeg; },
      setAim: function (d) { aimDeg = wrapAim(d); },
      getObstacles: function () { return obstacles.map(function (o) { return o.name; }); },
      getDangerStart: function () { return dangerStart(); },
      getBurstThreshold: function () { return burstThreshold; },
      getStemDirY: function () {
        return new THREE.Vector3(0, 1, 0).applyQuaternion(mikanGroup.quaternion).y;
      },
      getBallPos: function () { return { x: ball.pos.x, y: ball.pos.y, z: ball.pos.z }; },
      start: startGamePlay,
      shootAtPower: function (p) {
        if (state !== 'aim') return false;
        swingPower = p;
        power = p;
        setPowerMeter(p);
        state = 'swing';
        swingT = 0;
        launched = false;
        hitBtn.disabled = true;
        return true;
      },
      burstNow: function () {
        if (state !== 'aim' && state !== 'charging') return false;
        doBurst();
        return true;
      }
    };
  };
})();
