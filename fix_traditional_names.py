# -*- coding: utf-8 -*-
"""俗名 → 系统名 + 位次升序归一 + 名字内括号注（2026-12-04）

俗名映射以英文名为准（英文已是系统名，无歧义），中文按位次升序重排。
另修正：5-硝基藜芦醛 旧映射（4,5-二甲氧基-2-硝基 → 3,4-二甲氧基-5-硝基）。
"""
import json, os, re, sys

BASE = r'C:/Users/bc/cocrystal/search/data'

# 俗名 -> 中文芳基（不含「苯基」），位次升序
TBL = {
    '香草': '3-甲氧基-4-羟基',
    '异香草': '3-羟基-4-甲氧基',
    '乙基香草': '3-乙氧基-4-羟基',
    '5-氟香草': '3-氟-4-羟基-5-甲氧基',
    '5-氯香草': '3-氯-4-羟基-5-甲氧基',
    '5-碘香草': '3-碘-4-羟基-5-甲氧基',
    '5-甲基香草': '3-甲氧基-4-羟基-5-甲基',
    '6-溴香草': '2-溴-4-羟基-5-甲氧基',
    '6-溴异香草': '2-溴-5-羟基-4-甲氧基',
    '藜芦': '3,4-二甲氧基',
    '5-硝基藜芦': '3,4-二甲氧基-5-硝基',
    '丁香': '3,5-二甲氧基-4-羟基',
}

# 旧形成的俗名芳基串 -> 位次升序（跨库统一）
ASCEND = [
    ('4-羟基-3-甲氧基苯基', '3-甲氧基-4-羟基苯基'),
    ('4-羟基-3-碘-5-甲氧基苯基', '3-碘-4-羟基-5-甲氧基苯基'),
    ('4-羟基-3-甲氧基-5-甲基苯基', '3-甲氧基-4-羟基-5-甲基苯基'),
    ('4-羟基-3-甲氧基-5-硝基苯基', '3-甲氧基-4-羟基-5-硝基苯基'),
    ('4-羟基-3,5-二甲氧基苯基', '3,5-二甲氧基-4-羟基苯基'),
    ('4,5-二甲氧基-2-硝基苯基', '3,4-二甲氧基-5-硝基苯基'),
    ('2-羟基-4-甲氧基苯基', '4-甲氧基-2-羟基苯基'),
]

DROP_NOTE = ['（异噁唑）', '（尿嘧啶醛）', '（丁香醛）', '（吉拉德试剂P）']
SALT = [('（二钠盐）', '二钠盐'), ('（钠盐）', '钠盐')]


def fix(n):
    if not re.search(r'香草|藜芦|丁香|（|4-羟基-3|4,5-二甲氧基-2-硝基', n):
        return n
    for x in DROP_NOTE:
        n = n.replace(x, '')
    for k in sorted(TBL, key=len, reverse=True):
        t = TBL[k] + '苯基'
        for suf, tail in (('醛亚甲基', '亚甲基'), ('亚甲基', '亚甲基'), ('醛基', ''), ('基', '')):
            n = n.replace(k + suf, t + tail)
        n = n.replace(k, t)
    for a, b in ASCEND:
        n = n.replace(a, b)
    for a, b in SALT:
        n = n.replace(a, b)
    return n


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    tot = 0
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            n2 = fix(r.get('n', ''))
            if n2 != r['n']:
                dirty += 1
                if apply:
                    r['n'] = n2
        if dirty:
            tot += dirty
            print('%-22s %d' % (sh, dirty))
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
