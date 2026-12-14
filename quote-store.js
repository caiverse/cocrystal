/* 询价清单 —— 纯前端本地存储（无价格 / 无会员 / 无后端）。
 * 首页与产物库检索站共用。数据存 localStorage，仅在本机浏览器可见。
 * 用途：从 275 万条库里挑目标结构（code / 名称 / 分子式），生成询价清单发邮件。
 */
(function (global) {
  'use strict';
  var KEY = 'cocrystal_quote_v1';

  function read() {
    try {
      var raw = global.localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }
  function write(arr) {
    try { global.localStorage.setItem(KEY, JSON.stringify(arr)); } catch (e) {}
    emit();
  }
  function emit() {
    try {
      global.dispatchEvent(new CustomEvent('quotechange', { detail: { count: read().length } }));
    } catch (e) {}
  }
  function normalize(r) {
    return {
      code: String(r.code || ''),
      name: String(r.n || r.name || ''),
      en: String(r.e || r.ename || ''),
      cat: String(r.g || r.cat || ''),
      f: String(r.f || r.formula || ''),
      m: r.m != null ? r.m : (r.mw != null ? r.mw : ''),
      cas: String(r.c || r.cas || ''),
      s: String(r.s || r.smiles || ''),
      src: String(r.r || r.src || ''),
      qty: 1
    };
  }

  var API = {
    key: KEY,
    list: read,
    count: function () { return read().length; },
    has: function (code) {
      return read().some(function (d) { return d.code === code; });
    },
    add: function (r) {
      var d = normalize(r);
      if (!d.code && !d.name && !d.f) return false;
      var arr = read();
      var key = d.code || (d.name + '|' + d.f);
      if (arr.some(function (x) { return (x.code || (x.name + '|' + x.f)) === key; })) return false;
      arr.push(d);
      write(arr);
      return true;
    },
    addMany: function (rows) {
      var n = 0;
      rows.forEach(function (r) { if (API.add(r)) n++; });
      return n;
    },
    remove: function (code) {
      write(read().filter(function (d) { return d.code !== code; }));
    },
    removeKeys: function (keys) {
      var set = {};
      keys.forEach(function (k) { set[k] = 1; });
      write(read().filter(function (d) { return !set[d.code]; }));
    },
    clear: function () { write([]); },
    setQty: function (code, qty) {
      var arr = read();
      arr.forEach(function (d) { if (d.code === code) d.qty = Math.max(1, parseInt(qty, 10) || 1); });
      write(arr);
    },
    text: function () {
      var arr = read();
      if (!arr.length) return '';
      var lines = ['长沙共晶科技有限公司 · 目标结构询价清单', '生成时间：' + new Date().toLocaleString('zh-CN'), '数量：' + arr.length + ' 条', ''];
      arr.forEach(function (d, i) {
        lines.push((i + 1) + '. ' + (d.name || d.f || d.code));
        lines.push('   产品代码：' + (d.code || '—'));
        if (d.f) lines.push('   分子式：' + d.f + (d.m ? '  MW ' + d.m : ''));
        if (d.cas) lines.push('   CAS：' + d.cas);
        if (d.cat) lines.push('   分类：' + d.cat);
        if (d.src) lines.push('   来源：' + d.src);
        if (d.s) lines.push('   SMILES：' + d.s);
        lines.push('   数量：' + d.qty);
        lines.push('');
      });
      lines.push('备注：以上结构为候选目标，价格与交付周期另行商议。');
      return lines.join('\n');
    },
    csv: function () {
      var arr = read();
      function q(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }
      var rows = [['序号', '产品代码', '名称', '英文名', '分类', '分子式', '分子量', 'CAS', '数量', 'SMILES', '来源库']];
      arr.forEach(function (d, i) {
        rows.push([i + 1, d.code, d.name, d.en, d.cat, d.f, d.m, d.cas, d.qty, d.s, d.src]);
      });
      return '\ufeff' + rows.map(function (r) { return r.map(q).join(','); }).join('\r\n');
    },
    mailto: function (email) {
      var t = API.text();
      return 'mailto:' + (email || 'caib@cocrystal.cn') +
        '?subject=' + encodeURIComponent('询价清单（' + API.count() + ' 条目标结构）') +
        '&body=' + encodeURIComponent(t);
    }
  };

  global.QuoteStore = API;
  // 页面加载后刷新所有角标
  function paint() {
    var n = API.count();
    var nodes = document.querySelectorAll('[data-quote-count]');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].textContent = n > 99 ? '99+' : String(n);
      nodes[i].style.display = n ? '' : 'none';
    }
  }
  document.addEventListener('DOMContentLoaded', paint);
  if (global.addEventListener) global.addEventListener('quotechange', paint);
  paint();
})(window);
