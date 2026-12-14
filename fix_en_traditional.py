# -*- coding: utf-8 -*-
"""英文俗名 → 系统名（2026-12-04）"""
import json, os, re, sys
BASE = r'C:/Users/bc/cocrystal/search/data'

EN = [
    ('5-nitroveratraldehydemethylene', '3,4-dimethoxy-5-nitrobenzylidene'),
    ('5-nitrovanillinmethylene', '4-hydroxy-3-methoxy-5-nitrobenzylidene'),
    ('isovanillinmethylene', '3-hydroxy-4-methoxybenzylidene'),
    ('vanillinmethylene', '4-hydroxy-3-methoxybenzylidene'),
    ('veratraldehydemethylene', '3,4-dimethoxybenzylidene'),
    ('5-nitroveratraldehyde', '3,4-dimethoxy-5-nitrophenyl'),
    ('5-nitrovanillin', '4-hydroxy-3-methoxy-5-nitrophenyl'),
    ('ethyl vanillinyl', '3-ethoxy-4-hydroxyphenyl'),
    ('ethyl vanillin', '3-ethoxy-4-hydroxyphenyl'),
    ('isovanillinyl', '3-hydroxy-4-methoxyphenyl'),
    ('vanillinyl', '4-hydroxy-3-methoxyphenyl'),
    ('isovanillin', '3-hydroxy-4-methoxyphenyl'),
    ('vanillin', '4-hydroxy-3-methoxyphenyl'),
    ('benzaldehyde, 3-amino-', '3-aminophenyl'),
    ('4-amino-3-methoxybenzaldehyde', '4-amino-3-methoxyphenyl'),
    ('3-methoxybenzaldehyde-4-yl', '4-formyl-3-methoxyphenyl'),
    ('4-aminobenzaldehyde', '4-aminophenyl'),
    ('2-aminobenzaldehyde', '2-aminophenyl'),
    ('benzaldehyde-2-yl', '2-formylphenyl'),
    ('benzaldehyde-4-yl', '4-formylphenyl'),
    ('2,3-dimethoxybenzaldehyde', '2,3-dimethoxyphenyl'),
]
EN.sort(key=lambda t: len(t[0]), reverse=True)


def fix(e):
    for a, b in EN:
        if a in e:
            e = e.replace(a, b)
    return e


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    tot = 0
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            e2 = fix(r.get('e', ''))
            if e2 != r['e']:
                dirty += 1
                if apply:
                    r['e'] = e2
        if dirty:
            tot += dirty
            if apply:
                tmp = p + '.tmp'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
                os.replace(tmp, p)
                man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('改动 %d' % tot)
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已同步')


if __name__ == '__main__':
    main('--apply' in sys.argv)
