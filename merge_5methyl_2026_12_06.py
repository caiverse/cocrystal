# -*- coding: utf-8 -*-
"""2026-12-06 第二批入库：5-甲基-1,3-环己二酮（CAS 4341-24-6）两条线

复用 merge_expansion_2026_12_06.py 的全套逻辑，只换 SRC / PLAN：
  · 5-甲基吖啶二酮（N-H）            : new
  · 胺取代5-甲基吖啶二酮              : new
  · 5-甲基二酮酯二氢喹啉（N-H）       : new
  · 胺取代5-甲基二酮酯二氢喹啉        : new
全部为全新库，新开分片，既有分片一律不动。

用法：python merge_5methyl_2026_12_06.py [--dry] [--write]
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import merge_expansion_2026_12_06 as M

M.SRC = 'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/扩库_5甲基_2026-12-06'
M.PLAN = {
    '胺取代5-甲基吖啶二酮':       ('胺取代5-甲基吖啶二酮', 'new', 'amine'),
    '5-甲基吖啶二酮':             ('5-甲基吖啶二酮', 'new', 'nh'),
    '胺取代5-甲基二酮酯二氢喹啉': ('胺取代5-甲基二酮酯二氢喹啉', 'new', 'amine'),
    '5-甲基二酮酯二氢喹啉':       ('5-甲基二酮酯二氢喹啉', 'new', 'nh'),
}

if __name__ == '__main__':
    sys.exit(M.main())
