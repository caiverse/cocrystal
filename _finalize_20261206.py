# -*- coding: utf-8 -*-
"""收尾修两处：
1) 8 条记录命名——_rename_amines 用 "CAS 是否在 a 里" 判胺，遇到醛/胺同 CAS
   (90151-40-9 4-氨基-3-甲氧基苯甲醛) 会串位，把 N-(4-甲酰基苯基) 误改成
   N-(2-甲氧基-4-甲酰基苯基)；另有 5-氨基间苯二甲酸(99-31-0) 未改到 3,5-。
2) fp_chunks.json 自扩库以来从未同步（numRecords 停在 3,934,537，chunks 只有 458 项），
   导致 prepush_audit 索引对账 FAIL。按 manifest.shards 重建。

用法：python _finalize_20261206.py [--dry|--write]
"""
import json, os, re, sys

DATA = 'C:/Users/bc/cocrystal/search/data'
PV_N = 2000

CASK = re.compile(r'\(CAS ([0-9-]+)\)')


def amine_cas(a):
    """a 形如 '醛名 (CAS x)' 或 '醛名 (CAS x); 胺名 (CAS y)'，返回胺的 CAS（无胺返回 None）"""
    m = CASK.findall(a)
    return m[-1] if len(m) > 1 else None


# (胺 CAS) -> (旧片段, 新片段)，只改 N-/1- 后的胺位
FIXES = [
    # 醛是 90151-40-9、胺是 556-18-3(对氨基苯甲醛) 的那条被上一版脚本串位误改，撤回
    ('556-18-3', '2-甲氧基-4-甲酰基苯基', '4-甲酰基苯基',
     '2-methoxy-4-formylphenyl', '4-formylphenyl'),
    # 5-氨基间苯二甲酸：两个羧基在 3',5'
    ('99-31-0', '3,4-二羧基苯基', '3,5-二羧基苯基',
     '3,4-dicarboxyphenyl', '3,5-dicarboxyphenyl'),
]


def main():
    write = '--write' in sys.argv
    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    catmap = json.load(open(os.path.join(DATA, 'category_shards.json'), encoding='utf-8'))
    pvman = json.load(open(os.path.join(DATA, 'preview', 'manifest.json'), encoding='utf-8'))

    n_fix = 0
    for name in man['shards']:
        p = os.path.join(DATA, name)
        rows = json.load(open(p, encoding='utf-8'))
        ch = 0
        for r in rows:
            acs = amine_cas(r.get('a', ''))
            if not acs:
                continue
            for cas, ozh, nzh, oen, nen in FIXES:
                if cas != acs:
                    continue
                for pre in ('N-', '1-'):
                    for key, old, new in (('n', ozh, nzh), ('e', oen, nen)):
                        src, dst = '%s(%s)' % (pre, old), '%s(%s)' % (pre, new)
                        if src in r[key]:
                            r[key] = r[key].replace(src, dst)
                            ch += 1
        if not ch:
            continue
        n_fix += ch
        print('  %-20s 修正 %d' % (name, ch))
        if write:
            blob = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
            with open(p, 'w', encoding='utf-8', newline='') as f:
                f.write(blob)
            i = man['shards'].index(name)
            man['bytes'][i] = len(blob.encode('utf-8'))
            pv = os.path.join(DATA, 'preview', name.replace('.json', '.pv.json'))
            if os.path.exists(pv):
                with open(pv, 'w', encoding='utf-8', newline='') as f:
                    json.dump(rows[:PV_N], f, ensure_ascii=False, separators=(',', ':'))
                pvman[name] = {'file': os.path.basename(pv), 'n': min(PV_N, len(rows)),
                               'total': len(rows), 'v': man['bytes'][i]}
    print('命名修正 %d 处' % n_fix)

    # ---- fp_chunks 重建 ----
    fpc = json.load(open(os.path.join(DATA, 'fp_chunks.json'), encoding='utf-8'))
    chunks, counts = [], []
    for name in man['shards']:
        sn = int(name.split('.')[1])
        chunks.append('fp.%d.bin' % sn)
        counts.append(catmap['shardCounts'][name])
    total = sum(counts)
    print('fp_chunks: %d 项 -> %d 项，numRecords %d -> %d'
          % (len(fpc['chunks']), len(chunks), fpc['numRecords'], total))
    assert total == catmap['count'] == man['count'], (total, catmap['count'], man['count'])

    if not write:
        print('DRY-RUN（未写盘）'); return 0
    fpc['chunks'] = chunks
    fpc['counts'] = counts
    fpc['numRecords'] = total
    json.dump(fpc, open(os.path.join(DATA, 'fp_chunks.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    json.dump(man, open(os.path.join(DATA, 'products.manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    json.dump(pvman, open(os.path.join(DATA, 'preview', 'manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    print('已写盘')
    return 0


if __name__ == '__main__':
    sys.exit(main())
