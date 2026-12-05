#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""只读扫描：剩余命名风格缺陷分类统计（不写任何数据）。

分类：
  A  中文冗余括号     1-(苯基) / 3-(甲基) 这类只包一个简单取代基
  B  英文冗余括号     1-(phenyl) / 3-(methyl)
  C  杂芳基旧式位次   2-吡啶基 / 3-呋喃基（应写 吡啶-2-基）
  D  试剂名漏进产物名 苯甲醛 / 苯胺 / 醛 结尾
  E  N'- 后直接跟位次   N'-4-甲基苯基…（缺方括号）
  F  亚甲基前缺括号    4-氯喹啉-3-亚甲基（环上有位次却没包起来）
用法：python scan_style.py [--samples N]
"""
import argparse, glob, json, os, re, sys
from collections import Counter

DATA = 'C:/Users/bc/cocrystal/search/data'

SIMP_ZH = ('苯基|甲基|乙基|丙基|异丙基|丁基|叔丁基|氟|氯|溴|碘|羟基|氨基|'
           '甲氧基|乙氧基|氰基|硝基|三氟甲基|羧基|甲酰基|巯基|乙烯基|苯甲酰基')
SIMP_EN = ('phenyl|methyl|ethyl|propyl|isopropyl|butyl|tert-butyl|fluoro|chloro|'
           'bromo|iodo|hydroxy|amino|methoxy|ethoxy|cyano|nitro|trifluoromethyl|'
           'carboxy|formyl|mercapto|vinyl|benzoyl')

PAT = {
    'A': re.compile(r'(?<=[0-9)])(?:-)?-\((%s)\)' % SIMP_ZH),
    'B': re.compile(r'(?<=[0-9)])(?:-)?-\((%s)\)(?![a-z])' % SIMP_EN),
    'C': re.compile(r'(\d)-(吡啶|呋喃|噻吩|吡咯|嘧啶|哒嗪|吡嗪|噻唑|噁唑|咪唑|吲哚|萘|喹啉|异喹啉|苯并呋喃|苯并噻吩|[一-龥]{0,6}唑)基'),
    'D': re.compile(r'(?:^|[\[\(（、,，])\s*(?:\d+-)?(?:苯甲醛|苯胺|苯酚|苯硫酚|苯甲酸|苯乙酮)(?![一-龥])'),
    'E': re.compile(r"N'-(?:\d+)-"),
    'F': re.compile(r'(?<![)）\]])\d+-[一-龥]{1,6}(?:环|啶|啉|唑|吩|萘|苯)?-\d+-亚甲基'),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--samples', type=int, default=3)
    a = ap.parse_args()
    cnt = Counter()
    sample = {k: [] for k in PAT}
    SHARD = re.compile(r'products\.(\d+)\.json$')
    files = sorted([p for p in glob.glob(DATA + '/products.*.json') if SHARD.search(p)],
                   key=lambda p: int(SHARD.search(p).group(1)))
    ZH_KEYS = 'ACDEF'
    for p in files:
        rs = json.load(open(p, encoding='utf-8'))
        for r in rs:
            for key in ('n', 'e'):
                s = r.get(key, '')
                if not s:
                    continue
                for k, rx in PAT.items():
                    if (key == 'n') != (k in ZH_KEYS):
                        continue
                    m = rx.search(s)
                    if m:
                        cnt[k] += 1
                        if len(sample[k]) < a.samples:
                            sample[k].append('%s | %s' % (os.path.basename(p), s[:110]))
    for k in sorted(PAT):
        print('[%s] %d' % (k, cnt[k]))
        for s in sample[k]:
            print('    ', s)


if __name__ == '__main__':
    main()
