// game.js - みかんロングドライブ
// 鏡餅の上のミカンを打ち出し、3球の合計飛距離を競う3Dゲーム。
// パワーを溜めすぎるとミカンが破裂してその球は0mになる。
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

  // --- ランキング用スコア送信（1プレイ1回、おしまいボタンで送信） ---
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
  var AIM_MAX_DEG = 14;            // 左右の狙い幅
  var LAUNCH_ELEV_DEG = 13;        // 打ち出し角度
  var GRAVITY = 9.8;
  var DRAG_K = 0.0018;             // 空気抵抗
  var MIKAN_R = 0.42;              // ミカンの半径(m)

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
      '#mld-bottom{position:absolute;left:0;right:0;bottom:0;padding:10px 14px calc(14px + env(safe-area-inset-bottom));z-index:5}' +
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
      'box-shadow:0 6px 18px rgba(0,0,0,.35);touch-action:none}' +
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
      '<div class="mld-chip" id="mld-wind"><span id="mld-wind-arrow">↑</span> <span id="mld-wind-text">風 0m/s</span></div>' +
      '<button class="mld-chip" id="mld-mute">🔊</button>' +
      '</div>' +
      '<div id="mld-live">0m</div>' +
      '<div id="mld-msg"></div>' +
      '<div id="mld-bottom">' +
      '<div id="mld-hint">画面を左右にスライドして狙う</div>' +
      '<div id="mld-meter-wrap"><div id="mld-meter-danger"></div>' +
      '<div id="mld-meter-fill"></div><div id="mld-meter-num">パワー 0</div></div>' +
      '<div id="mld-controls"><div id="mld-aim-label">◀ 狙い ▶</div>' +
      '<button id="mld-hit-btn">打つ</button></div>' +
      '</div>' +
      '<div class="mld-overlay" id="mld-title-overlay"><div class="mld-card">' +
      '<p class="mld-title">🍊 みかん<br>ロングドライブ</p>' +
      '<div class="mld-sub">和室の床の間から、里山の向こうへ！</div>' +
      '<div class="mld-howto">' +
      '👆 画面を左右にスライドして狙う<br>' +
      '🔘「打つ」を長押しでパワーを溜めて、離してショット<br>' +
      '⚠️ 赤いゾーンで溜めすぎるとミカンが破裂！<br>' +
      '🌬️ 地形と風はランダム。止まった場所から次のショット<br>' +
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
    scene.background = new THREE.Color(0x8fd3f4);
    scene.fog = new THREE.Fog(0xa8dcf5, 170, 620);

    var camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 900);
    camera.position.set(0, 5.4, -13);

    var hemi = new THREE.HemisphereLight(0xcfefff, 0x5d8a4a, 0.95);
    scene.add(hemi);
    var sun = new THREE.DirectionalLight(0xfff2d8, 0.85);
    sun.position.set(-40, 80, -30);
    scene.add(sun);

    window.addEventListener('resize', function () {
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(window.innerWidth, window.innerHeight);
    });

    // ---------- 地形 ----------
    var terrain = null; // {params, group}
    function makeTerrainParams() {
      return {
        p1: rand(0, Math.PI * 2), p2: rand(0, Math.PI * 2),
        p3: rand(0, Math.PI * 2), p4: rand(0, Math.PI * 2),
        amp: rand(0.95, 1.4),
        trend: rand(-0.009, 0.013) // 正=下り坂で転がりやすい
      };
    }
    function groundHeight(x, z) {
      var t = terrain.params;
      var h = t.amp * (
        2.1 * Math.sin(z * 0.021 + t.p1) * Math.cos(x * 0.028 + t.p2) +
        1.35 * Math.sin(z * 0.047 + t.p3 + x * 0.018) +
        0.65 * Math.sin(x * 0.085 + t.p4) * Math.sin(z * 0.066 + t.p1)
      );
      h -= t.trend * Math.min(Math.max(z, 0), 820);
      // ティー周辺は平らに
      var flat = smoothstep(6, 34, z);
      h *= flat;
      // 左右の端は谷の壁のように持ち上げる
      h += smoothstep(27, 58, Math.abs(x)) * 7 * flat;
      // 奥の果て
      h += smoothstep(880, 980, z) * 14;
      return h;
    }

    function disposeGroup(group) {
      group.traverse(function (obj) {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          var mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach(function (m) {
            if (m.map) m.map.dispose();
            m.dispose();
          });
        }
      });
      scene.remove(group);
    }

    function buildTerrain() {
      if (terrain && terrain.group) disposeGroup(terrain.group);
      terrain = { params: makeTerrainParams(), group: new THREE.Group() };
      var group = terrain.group;

      // 地面メッシュ（頂点カラー）
      var W = 140, L = 1040, SX = 70, SZ = 340, Z0 = -35;
      var geo = new THREE.PlaneGeometry(W, L, SX, SZ);
      geo.rotateX(-Math.PI / 2);
      var pos = geo.attributes.position;
      var colors = new Float32Array(pos.count * 3);
      var cFair = new THREE.Color(0x55a63d), cFair2 = new THREE.Color(0x68bb4b);
      var cRough = new THREE.Color(0x32662e), cHigh = new THREE.Color(0x7d9c4a);
      var tmpC = new THREE.Color();
      for (var i = 0; i < pos.count; i++) {
        var x = pos.getX(i), z = pos.getZ(i) + (Z0 + L / 2);
        var h = groundHeight(x, z);
        pos.setY(i, h);
        pos.setZ(i, z);
        var stripe = Math.floor(z / 14) % 2 === 0;
        tmpC.copy(stripe ? cFair : cFair2);
        var roughMix = smoothstep(15, 24, Math.abs(x));
        tmpC.lerp(cRough, roughMix);
        tmpC.lerp(cHigh, clamp((h - 2.5) / 9, 0, 0.55));
        var n = 0.96 + Math.random() * 0.08;
        colors[i * 3] = tmpC.r * n; colors[i * 3 + 1] = tmpC.g * n; colors[i * 3 + 2] = tmpC.b * n;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geo.computeVertexNormals();
      var ground = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true }));
      group.add(ground);

      // 距離ラインと標識（50mごと）
      for (var d = 50; d <= 850; d += 50) {
        var pts = [];
        for (var lx = -17; lx <= 17; lx += 2) {
          pts.push(new THREE.Vector3(lx, groundHeight(lx, d) + 0.07, d));
        }
        var lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
        var line = new THREE.Line(lineGeo,
          new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55 }));
        group.add(line);
        group.add(makeSign(d + 'm', 20.5, d));
        group.add(makeSign(d + 'm', -20.5, d));
      }

      // 木（左右のラフのみ。フェアウェイには置かない）
      var treeCount = 240;
      var coneGeo = new THREE.ConeGeometry(1.7, 5.4, 7);
      var trunkGeo = new THREE.CylinderGeometry(0.22, 0.3, 1.4, 6);
      var cones = new THREE.InstancedMesh(coneGeo,
        new THREE.MeshLambertMaterial({ color: 0x2e6b34 }), treeCount);
      var trunks = new THREE.InstancedMesh(trunkGeo,
        new THREE.MeshLambertMaterial({ color: 0x6b4a2a }), treeCount);
      var m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), pv = new THREE.Vector3();
      for (var ti = 0; ti < treeCount; ti++) {
        var side = Math.random() < 0.5 ? -1 : 1;
        var tx = side * rand(21, 60), tz = rand(-18, 920);
        var s = rand(0.75, 1.7);
        var ty = groundHeight(tx, tz);
        sc.set(s, s, s);
        pv.set(tx, ty + 0.7 * s, tz);
        m4.compose(pv, q, sc); trunks.setMatrixAt(ti, m4);
        pv.set(tx, ty + (1.4 + 2.7) * s, tz);
        m4.compose(pv, q, sc); cones.setMatrixAt(ti, m4);
      }
      group.add(cones); group.add(trunks);

      // 岩
      var rockCount = 48;
      var rocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(0.9, 0),
        new THREE.MeshLambertMaterial({ color: 0x9aa0a3 }), rockCount);
      for (var ri = 0; ri < rockCount; ri++) {
        var rside = Math.random() < 0.5 ? -1 : 1;
        var rx = rside * rand(19, 52), rz = rand(0, 880);
        var rs = rand(0.5, 1.6);
        q.setFromEuler(new THREE.Euler(rand(0, 3), rand(0, 3), rand(0, 3)));
        sc.set(rs, rs * 0.75, rs);
        pv.set(rx, groundHeight(rx, rz) + 0.3 * rs, rz);
        m4.compose(pv, q, sc); rocks.setMatrixAt(ri, m4);
      }
      q.identity();
      group.add(rocks);

      // 里山の山並み（雪をかぶった山が両側と奥に連なる）
      var mountainMat = new THREE.MeshLambertMaterial({ color: 0x6d8aa8 });
      var snowMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
      for (var mi = 0; mi < 16; mi++) {
        var mside = mi % 2 === 0 ? -1 : 1;
        var mx = mside * rand(105, 175);
        var mz = -40 + mi * 62 + rand(-18, 18);
        var mh = rand(38, 78), mr = rand(34, 58);
        var mountain = new THREE.Mesh(new THREE.ConeGeometry(mr, mh, 7), mountainMat);
        mountain.position.set(mx, mh / 2 - 4, mz);
        mountain.rotation.y = rand(0, Math.PI);
        group.add(mountain);
        var snow = new THREE.Mesh(new THREE.ConeGeometry(mr * 0.34, mh * 0.34, 7), snowMat);
        snow.position.set(mx, mh - 4 - mh * 0.17, mz);
        snow.rotation.y = mountain.rotation.y;
        group.add(snow);
      }
      // 奥の正面にも大きな山
      var farMountain = new THREE.Mesh(new THREE.ConeGeometry(150, 120, 8), mountainMat);
      farMountain.position.set(0, 52, 1080);
      group.add(farMountain);
      var farSnow = new THREE.Mesh(new THREE.ConeGeometry(51, 41, 8), snowMat);
      farSnow.position.set(0, 92, 1080);
      group.add(farSnow);

      scene.add(group);
    }

    function makeSign(text, x, z) {
      var cv = document.createElement('canvas');
      cv.width = 256; cv.height = 128;
      var c = cv.getContext('2d');
      c.fillStyle = 'rgba(255,251,240,0.95)';
      c.strokeStyle = '#e86a00'; c.lineWidth = 10;
      var r = 26;
      c.beginPath();
      c.moveTo(8 + r, 8); c.lineTo(248 - r, 8); c.quadraticCurveTo(248, 8, 248, 8 + r);
      c.lineTo(248, 120 - r); c.quadraticCurveTo(248, 120, 248 - r, 120);
      c.lineTo(8 + r, 120); c.quadraticCurveTo(8, 120, 8, 120 - r);
      c.lineTo(8, 8 + r); c.quadraticCurveTo(8, 8, 8 + r, 8);
      c.closePath(); c.fill(); c.stroke();
      c.fillStyle = '#c75400';
      c.font = '900 62px sans-serif';
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(text, 128, 68);
      var tex = new THREE.CanvasTexture(cv);
      var sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true }));
      sp.scale.set(5.6, 2.8, 1);
      sp.position.set(x, groundHeight(x, z) + 2.6, z);
      return sp;
    }

    // ---------- 雲 ----------
    var clouds = [];
    (function buildClouds() {
      var mat = new THREE.MeshLambertMaterial({ color: 0xffffff, transparent: true, opacity: 0.92 });
      for (var i = 0; i < 11; i++) {
        var g = new THREE.Group();
        var n = 3 + Math.floor(Math.random() * 3);
        for (var j = 0; j < n; j++) {
          var s = new THREE.Mesh(new THREE.SphereGeometry(rand(2.4, 4.6), 10, 8), mat);
          s.position.set(j * rand(2.2, 3.4) - n * 1.4, rand(-0.6, 0.6), rand(-1, 1));
          s.scale.y = 0.55;
          g.add(s);
        }
        g.position.set(rand(-90, 90), rand(42, 72), rand(-30, 900));
        scene.add(g);
        clouds.push(g);
      }
    })();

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
      kagami.position.y = 0.36; // 床の間の板の上に置く
      scene.add(kagami);
    })();
    var TEE_POS = new THREE.Vector3(0, 2.68, 0);

    // ---------- 和室の床の間（鏡餅のある場所） ----------
    (function buildTokonoma() {
      var wallMat = new THREE.MeshLambertMaterial({ color: 0xe8dcc4 });
      var woodMat = new THREE.MeshLambertMaterial({ color: 0x6b4a2a });
      var darkWoodMat = new THREE.MeshLambertMaterial({ color: 0x4a3220 });

      // 床の間の奥の壁と左右の壁
      // 奥の壁はカメラの後ろ（床の間の額縁のように柱と鴨居で見せる）
      var backWall = new THREE.Mesh(new THREE.BoxGeometry(17, 11, 0.4), wallMat);
      backWall.position.set(0, 5.5, -18);
      scene.add(backWall);
      [-8.5, 8.5].forEach(function (x) {
        var sideWall = new THREE.Mesh(new THREE.BoxGeometry(0.4, 11, 20), wallMat);
        sideWall.position.set(x, 5.5, -8);
        scene.add(sideWall);
      });
      // 床の間の床（一段上がった板の間）
      var alcoveFloor = new THREE.Mesh(new THREE.BoxGeometry(13, 0.36, 7.5), woodMat);
      alcoveFloor.position.set(0, 0.18, -1.2);
      scene.add(alcoveFloor);
      // 床柱と鴨居
      [-4.15, 4.15].forEach(function (x) {
        var pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.34, 9.5, 10), darkWoodMat);
        pillar.position.set(x, 4.75, 1.6);
        scene.add(pillar);
      });
      var lintel = new THREE.Mesh(new THREE.BoxGeometry(10.4, 0.45, 0.6), darkWoodMat);
      lintel.position.set(0, 9.7, 1.6);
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
      scroll.position.set(3.25, 4.9, 0.1);
      scroll.rotation.y = Math.PI; // カメラ側を向く
      scene.add(scroll);
      var scrollRod = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 2.2, 8), darkWoodMat);
      scrollRod.rotation.z = Math.PI / 2;
      scrollRod.position.set(3.25, 2.48, 0.15);
      scene.add(scrollRod);

      // 花瓶と松の枝（床の間の右側）
      var vase = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.5, 1.25, 12),
        new THREE.MeshLambertMaterial({ color: 0x3a5a7a }));
      vase.position.set(-3.25, 0.98, 0.1);
      scene.add(vase);
      for (var bi = 0; bi < 5; bi++) {
        var branch = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.06, 2.3, 6), darkWoodMat);
        branch.position.set(-3.25 + (bi - 2) * 0.24, 2.5, 0.1);
        branch.rotation.z = (bi - 2) * 0.34;
        scene.add(branch);
        var pineBall = new THREE.Mesh(new THREE.SphereGeometry(0.42, 10, 8),
          new THREE.MeshLambertMaterial({ color: 0x2e6b34 }));
        pineBall.position.set(-3.25 + (bi - 2) * 0.72, 3.55 - Math.abs(bi - 2) * 0.22, 0.1);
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

    // クラブ
    var clubPivot = new THREE.Group();
    clubPivot.position.set(0.95, 2.5, 0);
    (function buildClub() {
      var shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 2.5, 8),
        new THREE.MeshLambertMaterial({ color: 0xc0c6cc }));
      shaft.position.y = -1.25;
      var grip = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.7, 8),
        new THREE.MeshLambertMaterial({ color: 0x333a40 }));
      grip.position.y = -0.35;
      var head = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.34, 0.5),
        new THREE.MeshLambertMaterial({ color: 0xe86a00 }));
      head.position.set(0, -2.52, 0.12);
      clubPivot.add(shaft); clubPivot.add(grip); clubPivot.add(head);
      clubPivot.rotation.z = 0.32;
      scene.add(clubPivot);
    })();

    // 狙いの点線
    var aimDots = new THREE.Group();
    (function buildAimDots() {
      for (var i = 0; i < 9; i++) {
        var d = new THREE.Mesh(new THREE.SphereGeometry(0.21 - i * 0.01, 10, 8),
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
      size: 0.42, vertexColors: true, transparent: true, opacity: 0.95,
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
    function dangerStart() { return Math.max(66, DANGER_START - damage * 0.14); }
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
    function updateHud() {
      var icons = '';
      for (var i = 0; i < BALLS_PER_GAME; i++) {
        if (i < results.length) icons += results[i].burst ? '💥' : '🍊';
        else if (i === ballIndex && state !== 'title') icons += '🟠';
        else icons += '⚪';
      }
      ballsEl.innerHTML = icons + '<br>現在地 ' + Math.floor(reached) + 'm' +
        '<br>🍊状態 ' + conditionLabel();
      var label;
      if (wind.speed < 0.8) label = 'ほぼ無風';
      else if (wind.z > Math.abs(wind.x) * 1.4) label = '追い風';
      else if (wind.z < -Math.abs(wind.x) * 1.4) label = '向かい風';
      else if (wind.z > 1.8) label = '斜め追い風';
      else if (wind.z < -1.8) label = '斜め向かい風';
      else label = '横風';
      windTextEl.textContent = label + ' ' + wind.speed.toFixed(1) + 'm/s';
      windArrowEl.style.transform = 'rotate(' + wind.angleDeg + 'deg)';
      windArrowEl.style.opacity = wind.speed < 0.8 ? '0.35' : '1';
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
      var angle = Math.random() * Math.PI * 2; // 0=+Z(追い風方向)
      var speed = Math.pow(Math.random(), 0.75) * 8;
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
      // 傷んでいるほど弱いパワーでも破裂する
      burstThreshold = burstBase - damage * 0.16;
      clubPivot.visible = true;
      clubPivot.rotation.x = 0.12;
      clubPivot.position.set(ball.pos.x - 0.95, ball.pos.y + 0.2, ball.pos.z);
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
      burstThreshold = burstBase - damage * 0.16;
      clubPivot.visible = true;
      clubPivot.rotation.x = 0.12;
      clubPivot.position.set(ball.pos.x - 0.95, ball.pos.y + 0.2, ball.pos.z);
      newWind();
      state = 'aim';
      bottomEl.style.display = 'block';
      hitBtn.disabled = false;
      hintEl.textContent = 'ここから' + (ballIndex + 1) + '打目！スライドで狙い、「打つ」長押し！';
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
      hintEl.textContent = 'スライドで狙い、「打つ」長押し！';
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
      hintEl.textContent = '離すとショット！ 赤ゾーンは破裂注意⚠️';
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
      hintEl.textContent = 'スライドで狙い、「打つ」長押し！';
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
      hintEl.textContent = '溜めすぎた…！';
      // 破裂したらそこで終了。到達していた地点が記録になる
      results.push({ gain: 0, reached: reached, burst: true, damageAfter: damage });
      updateHud();
    }
    function launchBall() {
      var v = 13 + swingPower * 0.52;
      var elev = LAUNCH_ELEV_DEG * Math.PI / 180;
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
      var dist = Math.max(0, ball.pos.z);
      var carry = ball.carry === null ? dist : Math.max(0, ball.carry);
      var gain = dist - Math.max(0, shotStartPos.z);
      reached = dist;
      // 強く打つほど・着地の衝撃でミカンは傷んでいく（治らない）
      var wear = Math.max(3, (ball.shotPower - 55) * 0.45);
      damage = Math.min(90, damage + wear);
      results.push({
        gain: gain, reached: dist, carryGain: carry - Math.max(0, shotStartPos.z),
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
          '<div class="mld-result-detail">' + results.length + '打目 ＋' + Math.floor(r.gain) + 'm' +
          '（着地まで ' + Math.floor(r.carryGain) + 'm ＋ 転がり ' +
          Math.floor(Math.max(0, r.gain - r.carryGain)) + 'm）</div>';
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
          '＋' + Math.floor(r.gain) + 'm → ' + Math.floor(r.reached) + 'm地点');
      }).join('<br>');
      var comment;
      if (total >= 820) comment = '🏆 神業！里山を越えた！';
      else if (total >= 760) comment = '🎉 すごい！ギリギリの達人！';
      else if (total >= 690) comment = '👏 ナイスドライブ！';
      else if (total >= 580) comment = '🍊 いい感じ。もっと攻められるかも？';
      else if (total >= 380) comment = '🌱 安全運転。赤ゾーンを攻めてみよう';
      else comment = '💥 早々に破裂…！次は少し控えめに';
      $('mld-result-card').innerHTML =
        '<div class="mld-sub" style="margin-bottom:2px">最終到達距離</div>' +
        '<div class="mld-result-num">' + total + 'm</div>' +
        '<div class="mld-score-rows">' + rows + '</div>' +
        '<div class="mld-comment">' + comment + '</div>' +
        '<button class="mld-big-btn" id="mld-again-btn">もう一度</button>' +
        '<button class="mld-big-btn mld-sub-btn" id="mld-end-btn">おしまい</button>';
      bottomEl.style.display = 'none';
      $('mld-result-overlay').style.display = 'flex';
      Sound.fanfare();
      $('mld-again-btn').addEventListener('click', function () {
        Sound.init(); Sound.click();
        startGamePlay();
      });
      $('mld-end-btn').addEventListener('click', function () {
        Sound.init(); Sound.click();
        reportScore(total);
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

        var gh = groundHeight(p.x, p.z) + MIKAN_R * 0.92;
        if (p.y <= gh && v.y < 0) {
          p.y = gh;
          if (ball.carry === null) {
            ball.carry = p.z;
            showMsg('着地 ' + Math.floor(Math.max(0, p.z)) + 'm', 1000);
          }
          Sound.thud(Math.abs(v.y) * 0.014);
          spawnParticles(p, Math.min(30, 6 + Math.abs(v.y) * 1.6), 2.4, 2.2, JUICE_COLORS, 0.9);
          if (Math.abs(v.y) > 3.0) {
            v.y = -v.y * 0.42;
            v.x *= 0.78; v.z *= 0.78;
          } else {
            ball.rolling = true;
            v.y = 0;
            v.x *= 0.85; v.z *= 0.85;
          }
        }
      } else {
        // 転がり：斜面で加速・減速、ラフでは止まりやすい
        var e = 1.2;
        var gx = (groundHeight(p.x + e, p.z) - groundHeight(p.x - e, p.z)) / (2 * e);
        var gz = (groundHeight(p.x, p.z + e) - groundHeight(p.x, p.z - e)) / (2 * e);
        v.x += -GRAVITY * gx * 0.55 * dt;
        v.z += -GRAVITY * gz * 0.55 * dt;
        var speed = Math.hypot(v.x, v.z);
        var friction = Math.abs(p.x) > 16 ? 5.2 : 3.2;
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
        p.y = groundHeight(p.x, p.z) + MIKAN_R * 0.92 + hop;
        if (Math.hypot(v.x, v.z) < 0.85) {
          ball.restTime += dt;
          if (ball.restTime > 0.45) { finishShot(); return; }
        } else {
          ball.restTime = 0;
        }
      }
      if (ball.flightTime > 26) { finishShot(); return; } // 念のための打ち切り

      mikanGroup.position.copy(p);
      // ヘタも葉っぱも一緒に回る。転がりは進行方向に対して正しく回転
      var hSpeed = Math.hypot(v.x, v.z);
      if (hSpeed > 0.05) {
        var axis = new THREE.Vector3(v.z / hSpeed, 0, -v.x / hSpeed);
        var spin = hSpeed * dt / MIKAN_R * (ball.rolling ? 1 : 0.55);
        var dq = new THREE.Quaternion().setFromAxisAngle(axis, spin);
        mikanGroup.quaternion.premultiply(dq);
      }

      liveEl.textContent = Math.floor(Math.max(0, p.z)) + 'm';

      // 軌跡
      if (!ball.rolling && ball.flightTime % 0.06 < dt) {
        trailPoints.push(p.clone());
        if (trailPoints.length > 400) trailPoints.shift();
        trailLine.geometry.dispose();
        trailLine.geometry = new THREE.BufferGeometry().setFromPoints(trailPoints);
      }
    }

    // ---------- カメラ ----------
    var camPos = new THREE.Vector3(0, 5.4, -13);
    var camLook = new THREE.Vector3(0, 2, 30);
    function snapCameraToTee() {
      camPos.set(0, 5.4, -13);
      camLook.set(0, 2, 30);
      camera.position.copy(camPos);
      camera.lookAt(camLook);
    }
    function updateCamera(dt, time) {
      var targetPos, targetLook, stiff = 3.2;
      if (state === 'title') {
        targetPos = new THREE.Vector3(Math.sin(time * 0.14) * 7, 5.8, -13.5);
        targetLook = new THREE.Vector3(0, 2.2, 26);
        stiff = 1.2;
      } else if (state === 'flight' || state === 'shotResult' || state === 'final') {
        var p = ball.pos;
        var back = ball.rolling ? 11 : 15;
        var height = ball.rolling ? 4.6 : 6.4;
        targetPos = new THREE.Vector3(p.x * 0.82, Math.max(p.y + height, groundHeight(p.x, p.z) + 3.4), p.z - back);
        targetLook = new THREE.Vector3(p.x, p.y + 0.6, p.z + 13);
        stiff = state === 'flight' ? 4.2 : 2.0;
      } else {
        var aimRad = aimDeg * Math.PI / 180;
        var bp = ball.pos;
        targetPos = new THREE.Vector3(
          bp.x + Math.sin(aimRad) * 5,
          Math.max(bp.y + 3.4, groundHeight(bp.x, bp.z) + 4.6),
          bp.z - 13);
        targetLook = new THREE.Vector3(
          bp.x - Math.sin(aimRad) * 34, bp.y + 0.4, bp.z + 34);
        stiff = 3.6;
      }
      var t = 1 - Math.exp(-stiff * dt);
      camPos.lerp(targetPos, t);
      camLook.lerp(targetLook, t);
      camera.position.copy(camPos);
      if (camShake > 0.003) {
        camera.position.x += rand(-1, 1) * camShake * 0.35;
        camera.position.y += rand(-1, 1) * camShake * 0.35;
        camShake *= Math.exp(-5.5 * dt);
      }
      camera.lookAt(camLook);
    }

    // ---------- 入力 ----------
    var aimPointer = null, aimStartX = 0, aimStartDeg = 0;
    var chargePointer = null, chargeStartX = 0, chargeStartDeg = 0;

    renderer.domElement.addEventListener('pointerdown', function (e) {
      Sound.init();
      if (state !== 'aim') return;
      aimPointer = e.pointerId;
      aimStartX = e.clientX;
      aimStartDeg = aimDeg;
    });
    window.addEventListener('pointermove', function (e) {
      if (e.pointerId === aimPointer && state === 'aim') {
        aimDeg = clamp(aimStartDeg + (e.clientX - aimStartX) * 0.055, -AIM_MAX_DEG, AIM_MAX_DEG);
      }
      if (e.pointerId === chargePointer && state === 'charging') {
        // 溜めながらでも少しだけ狙いを直せる
        aimDeg = clamp(chargeStartDeg + (e.clientX - chargeStartX) * 0.04, -AIM_MAX_DEG, AIM_MAX_DEG);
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

      // 雲は風に流れる
      clouds.forEach(function (c) {
        c.position.x += (wind.x * 0.55 + 0.7) * dt;
        c.position.z += wind.z * 0.55 * dt;
        if (c.position.x > 120) c.position.x = -120;
        if (c.position.x < -120) c.position.x = 120;
        if (c.position.z > 950) c.position.z = -40;
        if (c.position.z < -50) c.position.z = 940;
      });

      if (state === 'aim' || state === 'charging') {
        // 狙いの点線
        aimDots.visible = true;
        aimDots.position.set(ball.pos.x, 0, ball.pos.z);
        aimDots.rotation.y = -aimDeg * Math.PI / 180;
        aimDots.children.forEach(function (d, i) {
          var wz = 4 + i * 3;
          var wx = ball.pos.x - Math.sin(aimDeg * Math.PI / 180) * wz;
          var zz = ball.pos.z + Math.cos(aimDeg * Math.PI / 180) * wz;
          d.position.y = groundHeight(wx, zz) + 0.35 + Math.sin(time * 4 - i * 0.7) * 0.09;
        });
        aimLabel.textContent = '狙い ' + (aimDeg === 0 ? 'まっすぐ' :
          (aimDeg > 0 ? '右 ' : '左 ') + Math.abs(aimDeg).toFixed(0) + '°');

        if (state === 'charging') {
          var elapsed = (now - chargeStartTime) / 1000;
          power = Math.min(100, Math.pow(elapsed / CHARGE_SECONDS, 1.15) * 100);
          setPowerMeter(power);
          Sound.chargeUpdate(power, dangerStart());
          // 危険ゾーンの予兆：震え・ヒビ・ミシミシ音
          var shakeAmp = power < 70 ? 0 : Math.pow((power - 70) / 30, 2) * 0.09;
          mikanGroup.position.set(
            shotStartPos.x + rand(-1, 1) * shakeAmp,
            shotStartPos.y + rand(-1, 1) * shakeAmp * 0.7,
            shotStartPos.z + rand(-1, 1) * shakeAmp
          );
          var swell = 1 + (power >= dangerStart() ? (power - dangerStart()) * 0.004 : 0);
          mikanGroup.scale.set(swell, swell, swell);
          var chargeStage = power >= dangerStart() + 8 ? 3 :
            power >= dangerStart() ? 2 : power >= dangerStart() - 12 ? 1 : 0;
          setCrackStage(Math.max(baseCrackStage(), chargeStage));
          if (power >= dangerStart()) {
            crackleTimer -= dt;
            if (crackleTimer <= 0) {
              Sound.crackle();
              crackleTimer = rand(0.05, 0.16);
            }
          }
          // クラブのバックスイング
          clubPivot.rotation.x = 0.12 + (power / 100) * 1.5;
          if (power >= burstThreshold) {
            mikanGroup.scale.set(1, 1, 1);
            doBurst();
          }
        } else {
          mikanGroup.position.copy(shotStartPos);
          mikanGroup.scale.set(1, 1, 1);
          setCrackStage(baseCrackStage());
          clubPivot.rotation.x = 0.12 + Math.sin(time * 1.8) * 0.05;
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
          launchBall();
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
        var gh = groundHeight(mp.x, mp.z);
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
