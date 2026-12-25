// loader.js - GitHub Pages側に置く。GRAVITY側のindex.htmlからはこのファイルだけを読む。
(function () {
  var baseURL = document.currentScript.src.replace(/[^/]*$/, '');
  var scripts = [
    'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
    'game.js'
  ];
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = src.indexOf('http') === 0 ? src : baseURL + src + '?v=' + Date.now();
      script.onload = resolve;
      script.onerror = function () { reject(new Error('Failed to load: ' + src)); };
      document.head.appendChild(script);
    });
  }
  async function init() {
    try {
      for (var i = 0; i < scripts.length; i++) await loadScript(scripts[i]);
      if (typeof window.startGame === 'function') window.startGame();
    } catch (e) {
      console.error(e);
      var top = (window.innerHeight >= 812 ? 98 : 74) + 20;
      document.getElementById('app').innerHTML =
        '<p style="color:#fff;text-align:center;margin-top:' + top + 'px;font-family:sans-serif">ゲームの読み込みに失敗しました。</p>';
    }
  }
  init();
})();
