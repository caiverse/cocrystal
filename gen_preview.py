#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成首屏预览片（preview shard）。

背景 / 为什么需要它
------------------
默认库分片 products.22.json 有 22 MB / 30,000 条，首屏只为显示第一页 24 张卡片却必须
整片下载 + 整片 JSON.parse。国内直连 GitHub Pages 实测 >75 秒仍未下完，页面一直转圈。

预览片 = 同一分片的**前 PREVIEW_N 条完整记录**（字段一个不少，不做裁剪，避免卡片/检索
字段缺失这类隐蔽 bug），约 1.4 MB。首屏先装预览片立即出内容，完整分片在后台静默加载，
到齐后无缝替换。

规则
----
1. 预览片是**派生文件**：分片重建后必须重新生成，否则首屏展示旧数据。
   缓存指纹 v = 源分片的 manifest.bytes，源分片一变 v 就变，浏览器不会拿旧预览。
2. 只处理 manifest 里 bytes >= MIN_MB 的分片（小分片本来就是 KB 级，没必要多一份）。
3. 幂等：manifest 里 v（源分片字节数）与本片现有记录一致则跳过，可反复跑。
4. 不加进 products.manifest.json —— 预览片不是正式分片，不参与 shardCounts/偏移对账，
   也不该被 prepush_audit 当成分片审计。

用法
----
    python gen_preview.py                 # 按默认库 + 大分片阈值生成
    python gen_preview.py --only products.22.json
    python gen_preview.py --n 2000 --min-mb 5
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'search', 'data')
PV_DIR = os.path.join(DATA, 'preview')
DEFAULT_N = 2000
DEFAULT_MIN_MB = 5.0


def load_json(path):
    with open(path, 'r', encoding='utf-8') as f:
        return json.load(f)


def dump_json(path, obj, indent=None):
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='') as f:
        json.dump(obj, f, ensure_ascii=False, separators=(',', ':')) if indent is None \
            else json.dump(obj, f, ensure_ascii=False, indent=indent)
    os.replace(tmp, path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--n', type=int, default=DEFAULT_N, help='预览条数（默认 2000）')
    ap.add_argument('--min-mb', type=float, default=10.0,
                    help='给大于该体积(MB)的分片都做预览（默认 10：109 片约 158MB；'
                         '5-10MB 的分片本身下载只要 1-3 秒，不值当各加 1.45MB）')
    ap.add_argument('--only', nargs='*', help='只处理指定分片名')
    args = ap.parse_args()

    man = load_json(os.path.join(DATA, 'products.manifest.json'))
    cat = load_json(os.path.join(DATA, 'category_shards.json'))
    shards = man['shards']
    sizes = man['bytes']
    size_of = dict(zip(shards, sizes))
    counts = cat.get('shardCounts') or {}

    if args.only:
        targets = [s for s in args.only if s in size_of]
        missing = [s for s in args.only if s not in size_of]
        if missing:
            print('警告: manifest 中不存在 %s' % ', '.join(missing))
    else:
        targets = [s for s in shards if args.min_mb > 0 and size_of[s] >= args.min_mb * 1048576]

    # 默认库一定做（即使体积未达阈值）
    default_shard = None
    d = cat.get('default')
    if d and d in (cat.get('byCategory') or {}):
        lst = cat['byCategory'][d]
        if lst:
            default_shard = lst[0]
            if default_shard not in targets:
                targets.insert(0, default_shard)

    os.makedirs(PV_DIR, exist_ok=True)
    pv_man_path = os.path.join(PV_DIR, 'manifest.json')
    pv_man = load_json(pv_man_path) if os.path.exists(pv_man_path) else {}

    made = skipped = 0
    total_new = 0
    for name in targets:
        src = os.path.join(DATA, name)
        src_bytes = size_of[name]
        rec = pv_man.get(name)
        out_name = name.replace('.json', '.pv.json')
        out_path = os.path.join(PV_DIR, out_name)

        if rec and rec.get('v') == src_bytes and os.path.exists(out_path):
            print('跳过 %-20s 已是最新（v=%d）' % (name, src_bytes))
            skipped += 1
            continue

        if not os.path.exists(src):
            print('警告: 源分片缺失 %s' % name)
            continue

        arr = load_json(src)
        n = min(args.n, len(arr))
        head = arr[:n]
        dump_json(out_path, head)
        pv_man[name] = {
            'file': out_name,
            'n': n,
            'total': len(arr),
            'v': src_bytes,          # 源分片字节数：内容一变指纹就变
        }
        sz = os.path.getsize(out_path)
        total_new += sz
        made += 1
        print('生成 %-20s %5d/%-6d 条  %6.2f MB  (源 %.1f MB, 省 %.0f%%)'
              % (name, n, len(arr), sz / 1048576, src_bytes / 1048576,
                 100.0 * (1 - sz / src_bytes)))

        # 顺带校验：预览片条数与源分片清单是否对得上（对不上说明分片是重建过的半成品）
        exp = counts.get(name)
        if isinstance(exp, int) and exp != len(arr):
            print('  ⚠ 源分片实际 %d 条，与 shardCounts(%d) 不符' % (len(arr), exp))

    dump_json(pv_man_path, pv_man, indent=1)
    print('\n完成：生成 %d 片，跳过 %d 片，新增 %.1f MB' % (made, skipped, total_new / 1048576))
    print('预览清单: %s（%d 条记录）' % (pv_man_path, len(pv_man)))
    if default_shard:
        print('默认库分片: %s -> %s' % (default_shard, pv_man.get(default_shard, {}).get('file', '(未生成)')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
