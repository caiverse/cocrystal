#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""命名整改一键跑：任何一次重建分片之后执行本脚本，把已知的命名缺陷一次性抹平。

顺序（幂等，可反复跑）：
  1 strip_reagent_tags.py   删中文/英文方括号原料标签
  2 fix_names_batch.py      环位标大小写 / 注释 / 取代基重复 / 双连字符 / 三嗪中文片段 / 空格 / 补括号
  3 fix_imide_core_name.py  吡啶·吡嗪酸酐产物母核（异吲哚 -> 吡咯并吡啶/吡嗪二酮）
  4 fix_residual_names.py   按 SMILES 兜底的个别残名
  5 name_audit.py           复核并输出 name_audit.json

用法: python name_fix_all.py
"""
import subprocess, sys, os

HERE = os.path.dirname(os.path.abspath(__file__))
STEPS = ['strip_reagent_tags.py', 'fix_names_batch.py', 'fix_imide_core_name.py',
         'fix_residual_names.py', 'name_audit.py']

for s in STEPS:
    print('\n=== %s ===' % s, flush=True)
    rc = subprocess.run([sys.executable, os.path.join(HERE, s)]).returncode
    if rc != 0:
        sys.exit('中止：%s 退出码 %d' % (s, rc))
print('\n全部完成。检查 name_audit.json 的 rules 与 dup_name 是否归零。')
