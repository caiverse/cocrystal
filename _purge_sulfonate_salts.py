# -*- coding: utf-8 -*-
"""清理「4-磺基苯基」盐形式重复（钠盐 13736-22-6 / 钾盐 54110-22-4）

三醛同产物：4-醛基苯磺酸(5363-54-2,游离酸) / 钠盐 / 钾盐，命名引擎给出同一中文名，
结构却不同（带 [Na+]/[K+] 抗衡离子）→ 中文同名异构，prepush_audit 判 FAIL。

按既定口径「盐形式按本体剔除」：删掉两条盐，只留游离酸。
默认只处理 458–481（本次新增批次）；--all 才动历史分片。

用法：python _purge_sulfonate_salts.py [--dry|--write] [--all]
"""
import glob, json, os, re, shutil, struct, sys
from collections import Counter

DATA = 'C:/Users/bc/cocrystal/search/data'
SALT_CAS = ('13736-22-6', '54110-22-4')
PV_N = 2000


def is_salt(r):
    a = r.get('a', '')
    return ('[Na+]' in r.get('s', '') or '[K+]' in r.get('s', '')) and any(c in a for c in SALT_CAS)


def fp_bytes(smiles_list, radius=2, nbits=2048):
    from rdkit import Chem, RDLogger
    from rdkit.Chem import AllChem
    RDLogger.DisableLog('rdApp.*')
    buf = bytearray(struct.pack('<I', len(smiles_list)))
    for s in smiles_list:
        m = Chem.MolFromSmiles(s) if s else None
        if m is None:
            buf += struct.pack('<H', 0); continue
        on = sorted(AllChem.GetMorganFingerprintAsBitVect(m, radius, nBits=nbits).GetOnBits())
        buf += struct.pack('<H', len(on))
        for b in on:
            buf += struct.pack('<H', b)
    return bytes(buf)


def main():
    write = '--write' in sys.argv
    allshard = '--all' in sys.argv
    lo, hi = (0, 9999) if allshard else (458, 481)

    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    catmap = json.load(open(os.path.join(DATA, 'category_shards.json'), encoding='utf-8'))
    stats = json.load(open(os.path.join(DATA, 'stats.json'), encoding='utf-8'))
    pvman = json.load(open(os.path.join(DATA, 'preview', 'manifest.json'), encoding='utf-8'))

    touched = {}      # name -> new_count
    removed = 0
    for p in sorted(glob.glob(DATA + '/products.*.json')):
        m = re.match(r'products\.(\d+)\.json$', os.path.basename(p))
        if not m:
            continue
        sn = int(m.group(1))
        if not (lo <= sn <= hi):
            continue
        rows = json.load(open(p, encoding='utf-8'))
        keep, drop = [], 0
        for r in rows:
            if is_salt(r):
                drop += 1
            else:
                keep.append(r)
        if not drop:
            continue
        for k, r in enumerate(keep):
            r['i'] = '%d_%d' % (sn, k)
        name = os.path.basename(p)
        touched[name] = (len(rows), len(keep), drop)
        removed += drop
        print('  %-20s %6d -> %6d （删 %d）' % (name, len(rows), len(keep), drop))
        if write:
            blob = json.dumps(keep, ensure_ascii=False, separators=(',', ':'))
            with open(p, 'w', encoding='utf-8', newline='') as f:
                f.write(blob)
            with open(os.path.join(DATA, 'fp.%d.bin' % sn), 'wb') as f:
                f.write(fp_bytes([r['s'] for r in keep]))
            i = man['shards'].index(name)
            man['bytes'][i] = len(blob.encode('utf-8'))
            pv = os.path.join(DATA, 'preview', name.replace('.json', '.pv.json'))
            if os.path.exists(pv):
                with open(pv, 'w', encoding='utf-8', newline='') as f:
                    json.dump(keep[:PV_N], f, ensure_ascii=False, separators=(',', ':'))
                pvman[name] = {'file': os.path.basename(pv), 'n': min(PV_N, len(keep)),
                               'total': len(keep), 'v': man['bytes'][i]}

    print('删除合计 %d 条，涉及 %d 个分片' % (removed, len(touched)))
    if not write:
        print('DRY-RUN（未写盘）'); return 0
    if not touched:
        print('无可处理分片'); return 0

    # 计数
    man['count'] -= removed
    catmap['count'] -= removed
    old = catmap['shardCounts']
    for name, (a, b, d) in touched.items():
        old[name] = b
    off = 0
    new_off = {}
    for name in catmap['shardOrder']:
        new_off[name] = off
        off += old[name]
    catmap['shardOffsets'] = new_off
    catmap['shardCounts'] = old
    stats['total'] -= removed
    stats['with_smiles'] -= removed
    for name, (a, b, d) in touched.items():
        for cat, shs in catmap['byCategory'].items():
            if shs == [name]:
                stats['by_category'][cat] = b
    # by_library 按类别前缀归并扣减
    lib_delta = Counter()
    for name, (a, b, d) in touched.items():
        for cat, shs in catmap['byCategory'].items():
            if shs == [name]:
                base = cat.rsplit('-', 1)[0] if cat.rsplit('-', 1)[-1].isdigit() else cat
                lib_delta[base + '_产物库_2026-12-06.csv'] += d
    for k, d in lib_delta.items():
        if k in stats['by_library']:
            stats['by_library'][k] -= d
    json.dump(man, open(os.path.join(DATA, 'products.manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    json.dump(catmap, open(os.path.join(DATA, 'category_shards.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    json.dump(stats, open(os.path.join(DATA, 'stats.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    json.dump(pvman, open(os.path.join(DATA, 'preview', 'manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    print('元数据已更新：total=%d' % stats['total'])
    return 0


if __name__ == '__main__':
    sys.exit(main())
