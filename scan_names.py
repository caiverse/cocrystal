# -*- coding: utf-8 -*-
"""全库命名缺陷扫描（2026-12-04）：换行/方括号标签/括号不配对/双连字符/缩式/A缩B"""
import json, os, re, collections
BASE = 'search/data'
man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))

PATS = {
    'newline': re.compile(r'[\r\n]'),
    'tag_br': re.compile(r'[【［\[]\s*(?:醛|酮|胺|酸|酚|醇|硫醇|腙|肼|酯|底物|原料|亲核|卤代|芳基|杂环|试剂)[^】］\]]*[】］\]]'),
    'bracket_any': re.compile(r'【|】|［|］'),
    'dbl_hyphen': re.compile(r'--'),
    'suo_zh': re.compile(r'缩(?!合)'),
    'space': re.compile(r'\s'),
}

def balanced(s):
    d = 0
    for ch in s:
        if ch in '([': d += 1
        elif ch in ')]':
            d -= 1
            if d < 0: return False
    return d == 0

def main():
    cnt = collections.Counter()
    samples = collections.defaultdict(list)
    byg = collections.Counter()
    for sh in man['shards']:
        for r in json.load(open(os.path.join(BASE, sh), encoding='utf-8')):
            n, e, s = r.get('n', ''), r.get('e', ''), r.get('s', '')
            for k, p in PATS.items():
                if k == 'bracket_any':
                    if p.search(n) or p.search(e):
                        cnt[k] += 1
                        if len(samples[k]) < 8: samples[k].append((r.get('g'), n[:60], e[:70]))
                elif k == 'dbl_hyphen':
                    if p.search(n) or p.search(e):
                        cnt[k] += 1
                        if len(samples[k]) < 8: samples[k].append((r.get('g'), n[:60], e[:70]))
                elif k == 'suo_zh':
                    if p.search(n):
                        cnt[k] += 1
                        if len(samples[k]) < 8: samples[k].append((r.get('g'), n[:60], e[:70]))
                elif k == 'space':
                    if p.search(n.strip()) or p.search(e.strip()):
                        cnt[k] += 1
                        if len(samples[k]) < 8: samples[k].append((r.get('g'), n[:60], e[:70]))
                else:
                    if p.search(n) or p.search(e):
                        cnt[k] += 1; byg[r.get('g', '')] += 1
                        if len(samples[k]) < 8: samples[k].append((r.get('g'), n[:60], e[:70]))
            for k, s2 in (('cn_unbal', n), ('en_unbal', e)):
                if not balanced(s2):
                    cnt[k] += 1
                    if len(samples[k]) < 8: samples[k].append((r.get('g'), s2[:80]))
    print('总记录', man['count'])
    for k in list(PATS) + ['cn_unbal', 'en_unbal']:
        print('%-12s %d' % (k, cnt[k]))
        for x in samples[k][:5]: print('     ', x)
    print('--- newline 按类目 ---')
    for g, c in byg.most_common(15): print('  %-40s %d' % (g, c))

if __name__ == '__main__':
    main()
