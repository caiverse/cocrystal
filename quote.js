/* 询价清单页交互：全选/删除/数量/导出/生成询价邮件。零后端、零价格。 */
(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }
  var S = window.QuoteStore;
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function key(d) { return d.code || (d.name + '|' + d.f); }

  function render() {
    var arr = S.list();
    var body = $('qbody');
    body.innerHTML = arr.map(function (d) {
      var mf = (d.f || '—') + (d.m ? ' <span class="qm">MW ' + esc(d.m) + '</span>' : '');
      return '<tr data-key="' + esc(key(d)) + '">'
        + '<td><input type="checkbox" class="qpick" value="' + esc(d.code) + '"></td>'
        + '<td><div class="qname">' + esc(d.name || d.f || d.code) + '</div>'
        + '<div class="qcode">' + esc(d.code) + (d.cas ? ' · CAS ' + esc(d.cas) : '') + '</div></td>'
        + '<td>' + esc(d.cat || '—') + '</td>'
        + '<td>' + mf + '</td>'
        + '<td><input type="number" class="qqty" min="1" value="' + (d.qty || 1) + '" style="width:58px"></td>'
        + '<td><button type="button" class="qdel" title="移除">✕</button></td>'
        + '</tr>';
    }).join('');
    $('qempty').style.display = arr.length ? 'none' : 'block';
    $('totalCount').textContent = arr.length;
    $('selCount').textContent = '0';
    $('checkAll').checked = false;
    $('btnSubmit').disabled = !arr.length;
    $('btnSubmit').textContent = arr.length ? '填写询价信息 →' : '清单为空';
    var csv = $('btnCsv');
    csv.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(S.csv());
    if (!arr.length) $('qformWrap').style.display = 'none';
    buildPreview();
  }

  function selected() {
    return Array.prototype.map.call(document.querySelectorAll('.qpick:checked'), function (x) { return x.value; });
  }
  function refreshSel() { $('selCount').textContent = selected().length; }

  function contactText() {
    var name = $('fName').value.trim(), org = $('fOrg').value.trim();
    var email = $('fEmail').value.trim(), phone = $('fPhone').value.trim();
    var note = $('fNote').value.trim();
    var s = '称呼：' + (name || '—') + '\n单位：' + (org || '—') + '\n邮箱：' + (email || '—')
      + '\n电话：' + (phone || '—');
    if (note) s += '\n备注：' + note;
    return s;
  }
  function buildPreview() {
    var t = S.text();
    $('qpreview').textContent = contactText() + '\n\n' + (t || '（清单为空）');
    $('btnMail').href = S.mailto('caib@cocrystal.cn') + '&body=' + encodeURIComponent(
      contactText() + '\n\n' + (t || '（清单为空）'));
  }

  $('checkAll').addEventListener('change', function () {
    var on = this.checked;
    Array.prototype.forEach.call(document.querySelectorAll('.qpick'), function (x) { x.checked = on; });
    refreshSel();
  });
  $('qbody').addEventListener('change', function (e) {
    if (e.target.classList.contains('qpick')) refreshSel();
    if (e.target.classList.contains('qqty')) {
      var tr = e.target.closest('tr');
      S.setQty(tr.getAttribute('data-key'), e.target.value);
    }
  });
  $('qbody').addEventListener('click', function (e) {
    if (!e.target.classList.contains('qdel')) return;
    S.remove(e.target.closest('tr').getAttribute('data-key'));
  });
  $('btnRemove').addEventListener('click', function () {
    var keys = selected();
    if (!keys.length) return;
    if (!confirm('从清单移除选中的 ' + keys.length + ' 项？')) return;
    S.removeKeys(keys);
  });
  $('btnClear').addEventListener('click', function () {
    if (confirm('清空整个询价清单？')) S.clear();
  });
  $('btnSubmit').addEventListener('click', function () {
    if (!S.count()) return;
    $('qformWrap').style.display = 'block';
    $('qformWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  ['fName', 'fOrg', 'fEmail', 'fPhone', 'fNote'].forEach(function (id) {
    $(id).addEventListener('input', buildPreview);
  });
  $('btnCopy').addEventListener('click', function () {
    var t = contactText() + '\n\n' + S.text();
    navigator.clipboard.writeText(t).then(function () {
      $('btnCopy').textContent = '已复制 ✓';
      setTimeout(function () { $('btnCopy').textContent = '复制询价单'; }, 1200);
    }).catch(function () { alert('复制失败，请手动选择下方文本复制。'); });
  });
  window.addEventListener('quotechange', render);
  render();
})();
