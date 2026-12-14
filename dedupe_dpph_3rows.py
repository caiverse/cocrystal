# -*- coding: utf-8 -*-
"""删除 DPPH 库的 2 条同源重复（游离酸/钠盐/钾盐给出同一结构，靠 code 加后缀消歧）。

一结构一 code 是硬规则；`CC-p60fJmyoQ-2/-3` 既违反规则也破坏 code 形状闸门
（^CC-[0-9A-Za-z]{9}$），prepush_audit 会 FAIL。保留游离酸那条（与名称一致）。

同步：products.109.json / fp.109.bin / manifest(count,bytes) / stats(total,by_*)
      / category_shards(count,shardCounts,shardOffsets,byCategory) / fp_chunks / index.html 数字
"""
import json, os, shutil, struct, sys, datetime
from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem

RDLogger.DisableLog('rdApp.*')
ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, 'search', 'data')
BAK = os.path.join(DATA, '_backup_dedupe_%s' % datetime.datetime.now().strftime('%Y%m%d_%H%M%S'))

SHARD = 'products.109.json'
DROP = {'CC-p60fJmyoQ-2', 'CC-p60fJmyoQ-3'}
CAT = 'DPPH醛肟酯'
LIB = 'DPPH_芳香醛_席夫碱产物库_2026-11-05'


def fp_bytes(smiles_list, radius=2, nbits=2048):
    buf = bytearray(struct.pack('<I', len(smiles_list)))
    for s in smiles_list:
        m = Chem.MolFromSmiles(s) if s else None
        if m is None:
            buf += struct.pack('<H', 0)
            continue
        fp = AllChem.GetMorganFingerprintAsBitVect(m, radius, nBits=nbits)
        on = sorted(fp.GetOnBits())
        buf += struct.pack('<H', len(on))
        for b in on:
            buf += struct.pack('<H', b)
    return bytes(buf)


def main():
    os.makedirs(BAK, exist_ok=True)
    p = os.path.join(DATA, SHARD)
    shutil.copy2(p, os.path.join(BAK, SHARD))
    shutil.copy2(os.path.join(DATA, 'fp.109.bin'), os.path.join(BAK, 'fp.109.bin'))

    rs = json.load(open(p, encoding='utf-8'))
    keep, gone = [], []
    for r in rs:
        (gone if r.get('code') in DROP else keep).append(r)
    if {r['code'] for r in gone} != DROP:
        print('!! 未全部命中:', DROP - {r['code'] for r in gone}); return 1
    with open(p, 'w', encoding='utf-8', newline='') as fh:
        fh.write(json.dumps(keep, ensure_ascii=False, separators=(',', ':')))
    print('%s: %d -> %d' % (SHARD, len(rs), len(keep)))
    for r in gone:
        print('   删除', r['code'], r['n'])

    fp = fp_bytes([r.get('s') for r in keep])
    open(os.path.join(DATA, 'fp.109.bin'), 'wb').write(fp)
    print('重建 fp.109.bin (%d 字节, %d 条)' % (len(fp), len(keep)))

    # ---- manifest ----
    mp = os.path.join(DATA, 'products.manifest.json')
    man = json.load(open(mp, encoding='utf-8'))
    counts = {}
    for s in man['shards']:
        counts[s] = len(json.load(open(os.path.join(DATA, s), encoding='utf-8')))
    man['bytes'] = [os.path.getsize(os.path.join(DATA, s)) for s in man['shards']]
    man['count'] = sum(counts.values())
    open(mp, 'w', encoding='utf-8', newline='').write(
        json.dumps(man, ensure_ascii=False, indent=2))
    print('manifest: count=%d' % man['count'])

    # ---- stats ----
    sp = os.path.join(DATA, 'stats.json')
    st = json.load(open(sp, encoding='utf-8'))
    st['total'] = man['count']
    st['with_smiles'] = man['count']
    st['by_category'][CAT] = st['by_category'].get(CAT, 0) - 2
    st['by_library'][LIB] = st['by_library'].get(LIB, 0) - 2
    open(sp, 'w', encoding='utf-8', newline='').write(
        json.dumps(st, ensure_ascii=False, separators=(',', ':')))
    print('stats: total=%d  %s=%d  %s=%d' % (st['total'], CAT, st['by_category'][CAT],
                                             LIB, st['by_library'][LIB]))

    # ---- category_shards ----
    cp = os.path.join(DATA, 'category_shards.json')
    cs = json.load(open(cp, encoding='utf-8'))
    off = 0
    for s in man['shards']:
        cs['shardOffsets'][s] = off
        cs['shardCounts'][s] = counts[s]
        off += counts[s]
    cs['count'] = off
    bc = cs['byCategory'].get(CAT, [])
    if SHARD in bc:
        cs['byCategory'][CAT] = [x for x in bc if x != SHARD] or bc
    open(cp, 'w', encoding='utf-8', newline='').write(
        json.dumps(cs, ensure_ascii=False, separators=(',', ':')))
    print('category_shards: count=%d  %s 分片=%s' % (cs['count'], CAT, cs['byCategory'].get(CAT)))

    # ---- fp_chunks ----
    fpj = os.path.join(DATA, 'fp_chunks.json')
    fpc = json.load(open(fpj, encoding='utf-8'))
    fpc['counts'] = [counts['products.%s.json' % c.split('.')[1]] for c in fpc['chunks']]
    fpc['numRecords'] = sum(fpc['counts'])
    open(fpj, 'w', encoding='utf-8', newline='').write(
        json.dumps(fpc, ensure_ascii=False, separators=(',', ':')))
    print('fp_chunks: numRecords=%d' % fpc['numRecords'])

    # ---- 首页数字 ----
    for h in ('index.html',):
        hp = os.path.join(ROOT, h)
        txt = open(hp, encoding='utf-8').read()
        old = '共 3,934,539 条化合物'
        new = '共 %s 条化合物' % format(man['count'], ',')
        if old in txt:
            open(hp, 'w', encoding='utf-8', newline='').write(txt.replace(old, new))
            print('%s: %s -> %s' % (h, old, new))
        else:
            print('!! %s 未找到旧数字' % h)

    ok = (man['count'] == st['total'] == cs['count'] == fpc['numRecords'])
    print('\n计数一致:', 'PASS' if ok else 'FAIL')
    print('备份:', BAK)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
