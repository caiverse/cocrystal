# -*- coding: utf-8 -*-
"""第四批命名整改（2026-12-05）

R6 中文 N- 后直接跟位次缺方括号：N-2-甲基苯基哒嗪 -> N-(2-甲基苯基)哒嗪
   （第二批只处理了带撇的 N'-，不带撇的 N- 漏了，5,530 条）
R7 英文 N-(简单基) 冗余括号：N-(phenyl) -> N-phenyl（147 条）

不碰另一会话正在改的 40 个分片；manifest 以 HEAD 为基准只更新写过的分片。
用法：python fix_names_v4.py [--apply]
"""
import json, os, re, subprocess, sys, collections

BASE = 'C:/Users/bc/cocrystal/search/data'
REPO = 'C:/Users/bc/cocrystal'
SHARD_RE = re.compile(r'products\.(\d+)\.json$')

SKIP = {46, 63, 64, 96, 126, 179, 180, 181, 182, 183, 184, 185, 188, 189, 190, 191,
        192, 193, 196, 197, 198, 201, 203, 205, 207, 209, 219, 227, 234, 273, 281,
        284, 303, 304, 312, 313, 314, 317, 325, 328}

# 只处理不带撇的 N-（带撇的 N'- 已在第二批补过，重复执行也应幂等：已带括号的不匹配）
R6 = re.compile(r"(?<![A-Za-z'])N-(?=\d)((?:\d+,)*\d+-(?:[一-龥（）()、,]+-)*"
                r"[一-龥]*?(?:苯基|萘基|吡啶基|呋喃基|噻吩基|环己基))")
R7 = re.compile(r"N-\((phenyl|methyl|ethyl|benzyl|naphthyl)\)")


def fix_pair(r):
    n, e = r.get('n', ''), r.get('e', '')
    notes = []
    n2 = R6.sub(lambda m: 'N-(%s)' % m.group(1), n)
    if n2 != n:
        notes.append('R6')
    e2 = R7.sub(lambda m: 'N-%s' % m.group(1), e)
    if e2 != e:
        notes.append('R7')
    return n2, e2, notes


def invariants(rs):
    bad_e = len({r.get('e', '') for r in rs}) != len({r.get('s', '') for r in rs})
    zh, dup = {}, 0
    for r in rs:
        k, s = r.get('n', ''), r.get('s', '')
        if k in zh and zh[k] != s:
            dup += 1
        zh.setdefault(k, s)
    return bad_e, dup


def main(apply=False):
    man = json.loads(subprocess.run(['git', '-C', REPO, 'show',
                                     'HEAD:search/data/products.manifest.json'],
                                    capture_output=True, text=True, check=True).stdout)
    hits = collections.Counter()
    nrec = 0
    rolled = []
    for sh in man['shards']:
        m = SHARD_RE.search(sh)
        if not m or int(m.group(1)) in SKIP:
            continue
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        bad0, dup0 = invariants(d)
        dirty = 0
        for r in d:
            n2, e2, notes = fix_pair(r)
            if n2 != r.get('n') or e2 != r.get('e'):
                dirty += 1
                r['_n'], r['_e'] = n2, e2
                for x in notes:
                    hits[x] += 1
        if not dirty:
            continue
        for r in d:
            if '_n' in r:
                r['n'], r['e'] = r.pop('_n'), r.pop('_e')
        bad1, dup1 = invariants(d)
        if (bad1 and not bad0) or dup1 > dup0:
            rolled.append(sh)
            print('%-22s dirty %d 回滚（英名非一一 %s->%s, 同名异构 %d->%d）'
                  % (sh, dirty, bad0, bad1, dup0, dup1))
            continue
        nrec += dirty
        print('%-22s dirty %d' % (sh, dirty))
        if apply:
            tmp = p + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
            os.replace(tmp, p)
            man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('--- 命中 ---')
    for k, v in hits.most_common():
        print('  %-4s %d' % (k, v))
    print('改动记录 %d | 回滚 %d' % (nrec, len(rolled)))
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已按 HEAD 基准同步')


if __name__ == '__main__':
    main('--apply' in sys.argv)
