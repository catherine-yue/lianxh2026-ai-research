// Inject copy buttons into plain `text` code blocks (pre.text)
(function () {
  function addCopyButtons() {
    document.querySelectorAll('pre.text').forEach(function (pre) {
      if (pre.querySelector('.text-copy-btn')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'text-copy-btn';
      btn.textContent = '复制';
      btn.setAttribute('aria-label', '复制代码');
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        var code = pre.querySelector('code');
        var text = (code ? code.innerText : pre.innerText).replace(/\n复制$/, '');
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = '已复制';
          btn.classList.add('copied');
          setTimeout(function () {
            btn.textContent = '复制';
            btn.classList.remove('copied');
          }, 1500);
        }).catch(function () {
          btn.textContent = '失败';
          setTimeout(function () { btn.textContent = '复制'; }, 1500);
        });
      });
      pre.appendChild(btn);
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', addCopyButtons);
  } else {
    addCopyButtons();
  }
})();
