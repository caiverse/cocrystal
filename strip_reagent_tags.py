#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""删除产物名里的「原料标签」尾巴。

口径（2026-12-03 用户要求）：中文名末尾的【醛：xxx】/［酸酐：xxx］/［二酮：xxx］
与英文名末尾的 [aldehyde: ...] / [anhydride: ...] / [diketone: ...] 整段删除，
括号连同内容一起删；正文里合法的定位符方括号（如 咪唑并[1,2-a]吡啶、
N,N'-双...[1,1':4',1''-terphenyl]...）一律保留。

原料信息本来就存在 a 字段（"苯甲醛 (CAS 100-52-7); ..."），删标签不丢料。

用法：
  python strip_reagent_tags.py --dry                 # 只统计
  python strip_reagent_tags.py                       # 备份 + 就地删除
  python strip_reagent_tags.py --shards 1 2 31
"""
import argparse, glob, json, os, re, shutil, time

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')
SHARD_RE = re.compile(r'products\.(\d+)\.json$')

# 中文：只在**末尾**匹配，避免误伤 咪唑并[1,2-a]吡啶 这类定位符
CN_TAG = re.compile(r'\s*[［【\[](?:醛|酸酐|二酮|酮|胺|酰肼|肼|酚|硫醇|醇)\s*[：:].*[］】\]]\s*$')
# 英文：只认具名标签，避免误伤 [1,1':4',1''-terphenyl] 这类合法方括号
EN_TAG = re.compile(r'\s*\[(?:aldehyde|anhydride|diketone|ketone|amine|hydrazide|hydrazine|phenol|thiol|alcohol)\s*:.*\]\s*$', re.I)
RESIDUAL = re.compile(r'[［【\[]\s*(?:醛|酸酐|二酮)\s*[：:]|\[(?:aldehyde|anhydride|diketone)\s*:', re.I)


def shard_paths(only):
    out = []
    for p in glob.glob(os.path.join(DATA, 'products.*.json')):
        m = SHARD_RE.search(p)
        if not m:
            continue
        if only and int(m.group(1)) not in only:
            continue
        out.append((int(m.group(1)), p))
    return sorted(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--shards', type=int, nargs='*')
    ap.add_argument('--dry', action='store_true')
    a = ap.parse_args()

    todo = []
    for i, p in shard_paths(a.shards):
        rs = json.load(open(p, encoding='utf-8'))
        cn = en = 0
        for r in rs:
            n2 = CN_TAG.sub('', r.get('n', ''))
            e2 = EN_TAG.sub('', r.get('e', ''))
            if n2 != r.get('n', ''):
                cn += 1
                r['n'] = n2
            if e2 != r.get('e', ''):
                en += 1
                r['e'] = e2
        if cn or en:
            todo.append((i, p, rs, cn, en))

    if not todo:
        print('没有需要处理的分片')
        return 0

    bak = os.path.join(DATA, '_backup_tagstrip_%s' % time.strftime('%Y%m%d_%H%M%S'))
    if not a.dry:
        os.makedirs(bak, exist_ok=True)

    tot_cn = tot_en = 0
    for i, p, rs, cn, en in todo:
        resid = sum(1 for r in rs if RESIDUAL.search(r.get('n', '')) or RESIDUAL.search(r.get('e', '')))
        print('分片 %-3d %-22s 记录 %6d | 删中文标签 %6d | 删英文标签 %6d | 残留 %d'
              % (i, os.path.basename(p), len(rs), cn, en, resid))
        tot_cn += cn
        tot_en += en
        if a.dry:
            continue
        shutil.copy2(p, os.path.join(bak, os.path.basename(p)))
        with open(p, 'w', encoding='utf-8') as f:
            json.dump(rs, f, ensure_ascii=False, separators=(',', ':'))
    print('合计：中文 %d 条 / 英文 %d 条%s' % (tot_cn, tot_en, '' if a.dry else '\n备份 -> ' + bak))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
