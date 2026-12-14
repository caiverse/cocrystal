#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""只读：统计「旧式杂芳基位次」与「N'- 缺方括号」两类真缺陷的准确规模。"""
import glob, json, re
from collections import Counter

DATA = 'C:/Users/bc/cocrystal/search/data'
SHARD = re.compile(r'products\.(\d+)\.json$')

# C1 中文：<位次>-<杂芳环>基  例 4-吡啶基 / 2-呋喃基 / 3-吲哚基
CZH = re.compile(r'(?<![0-9-])(\d+)-(吡啶|呋喃|噻吩|吡咯|嘧啶|哒嗪|吡嗪|噻唑|噁唑|异噁唑|'
                 r'咪唑|吡唑|三唑|四唑|吲哚|萘|喹啉|异喹啉|苯并呋喃|苯并噻吩|咔唑|吖啶)基')
# C2 英文：pyridin-4-yl 之外的旧式 <位次>-pyridinyl 等
CEN = re.compile(r'(?<![0-9-])(\d+)-(pyridin|furan|thiophen|pyrrol|pyrimidin|pyridazin|pyrazin|'
                 r'thiazol|oxazol|isoxazol|imidazol|pyrazol|triazol|tetrazol|indol|naphthalen|'
                 r'quinolin|isoquinolin)yl')
E = re.compile(r"N'-(?:\d+)-")

def main():
    cz, ce, e = Counter(), Counter(), Counter()
    rec = {'C-zh': 0, 'C-en': 0, 'E': 0}
    for p in sorted(glob.glob(DATA + '/products.*.json'), key=lambda x: int(SHARD.search(x).group(1)) if SHARD.search(x) else -1):
        if not SHARD.search(p):
            continue
        for r in json.load(open(p, encoding='utf-8')):
            n, en = r.get('n', ''), r.get('e', '')
            for m in CZH.finditer(n):
                cz[m.group(2)] += 1
            if CZH.search(n):
                rec['C-zh'] += 1
            for m in CEN.finditer(en):
                ce[m.group(2)] += 1
            if CEN.search(en):
                rec['C-en'] += 1
            if E.search(n):
                rec['E'] += 1
                e[n[:40]] += 1
    print('记录级计数:', rec)
    print('中文旧式杂芳基（按环）:', dict(cz.most_common(20)))
    print('英文旧式杂芳基（按环）:', dict(ce.most_common(20)))
    print('N\' 缺方括号样本:')
    for k, v in e.most_common(5):
        print('   ', v, k)

if __name__ == '__main__':
    main()
