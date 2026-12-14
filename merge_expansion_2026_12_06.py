# -*- coding: utf-8 -*-
"""2026-12-06 扩库入库：270,528 条新产品按「该归哪个库就归哪个库」落到 cocrystal.cn

策略（用户定：追加）：
  · 大库 → **新增分片**追加到末尾，既有分片一律不动
  · 4 个 N-H 小库（各 +18 条）→ 就地追加进原分片（文件仅 5KB，重写零风险）
  · 元数据 manifest / category_shards / stats / preview.manifest 同步；重算全库 offsets
  · 每个分片重建 fp.<N>.bin；>10MB 的生成预览片
  · 写前备份到 search/data/_backup_expand_20261206/

用法：python merge_expansion_2026_12_06.py [--dry] [--write]
"""
import csv, json, os, shutil, struct, sys, datetime
from collections import Counter, OrderedDict
from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fix_imine_site import make_code

RDLogger.DisableLog('rdApp.*')

DATA = 'C:/Users/bc/cocrystal/search/data'
SRC = 'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/扩库_2026-12-06'
MASTER_ALD = 'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/aldehyde_master_ext.json'
MASTER_AM = 'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/amine_master_ext.json'
CSD_DB = 'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/csd_inchi_idx.db'
BK = os.path.join(DATA, '_backup_expand_20261206')
SHARD_MAX = 30000
PV_N = 2000

CO = Chem.MolFromSmarts('[CX3]=[OX1]')
EST = Chem.MolFromSmarts('[CX3](=O)[OX2H0][#6]')
ALD = Chem.MolFromSmarts('[CX3H1](=[OX1])[#6]')

# CSV 类别 -> (目标分类基名, 模式, 附加信息)
#   mode 'new'  : 全新库，分片命名 <base>-1/-2...（单片则无后缀）
#   mode 'more' : 既有库，新开 <base>-4
#   mode 'grow' : 既有单片库，就地追加
PLAN = {
    '胺取代环戊二酮并吡啶二酮': ('胺取代环戊二酮并吡啶二酮', 'new', 'amine'),
    '环戊二酮并吡啶二酮':       ('环戊二酮并吡啶二酮', 'new', 'nh'),
    '胺取代茚二酮并吡啶二酮':   ('胺取代茚二酮并吡啶二酮', 'new', 'amine'),
    '茚二酮并吡啶二酮':         ('茚二酮并吡啶二酮', 'new', 'nh'),
    '胺取代吖啶二酮':           ('胺取代吖啶二酮', 'more', 'amine'),
    '胺取代二甲基吖啶二酮':     ('胺取代二甲基吖啶二酮', 'more', 'amine'),
    '胺取代二酮酯二氢喹啉':     ('胺取代二酮酯二氢喹啉', 'more', 'amine'),
    '胺取代二甲基二酮酯二氢喹啉': ('胺取代二甲基二酮酯二氢喹啉', 'more', 'amine'),
    'N-取代地平（二甲酯）':     ('N-取代地平（二甲酯）', 'more', 'd_甲基'),
    'N-取代地平（二乙酯）':     ('N-取代地平（二乙酯）', 'more', 'd_乙基'),
    'N-取代地平（二异丙酯）':   ('N-取代地平（二异丙酯）', 'more', 'd_异丙基'),
    'N-取代地平（二苄酯）':     ('N-取代地平（二苄酯）', 'more', 'd_苄基'),
    '吖啶二酮':                 ('吖啶二酮', 'grow', 'nh'),
    '二甲基吖啶二酮':           ('二甲基吖啶二酮', 'grow', 'nh'),
    '二酮酯二氢喹啉':           ('二酮酯二氢喹啉', 'grow', 'nh'),
    '二甲基二酮酯二氢喹啉':     ('二甲基二酮酯二氢喹啉', 'grow', 'nh'),
}


def fp_bytes(smiles_list, radius=2, nbits=2048):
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


def ortho_flag(smi):
    m = Chem.MolFromSmiles(smi)
    if m is None:
        return '否'
    hit = m.GetSubstructMatch(ALD)
    if not hit:
        return '否'
    c_ald, o, ipso = hit
    if not m.GetAtomWithIdx(ipso).IsInRing():
        return '否'
    rings = [set(r) for r in m.GetRingInfo().AtomRings()]
    for nb in m.GetAtomWithIdx(ipso).GetNeighbors():
        j = nb.GetIdx()
        if j == c_ald or not nb.IsInRing():
            continue
        R = next((s for s in rings if ipso in s and j in s), None)
        if R is None:
            continue
        for nb2 in nb.GetNeighbors():
            k = nb2.GetIdx()
            if k == ipso or k in R or nb2.GetAtomicNum() == 1:
                continue
            if sum(1 for z in nb2.GetNeighbors() if z.GetIdx() in R) >= 2:
                continue          # 稠合原子，不算取代基
            return '是(慎用)'
    return '否'


def cls_amine(smi):
    m = Chem.MolFromSmiles(smi)
    if m is None:
        return '脂肪胺'
    for a in m.GetAtoms():
        if (a.GetSymbol() == 'N' and a.GetTotalNumHs() == 2
                and a.GetDegree() == 1 and a.GetFormalCharge() == 0):
            return '芳胺' if a.GetNeighbors()[0].GetIsAromatic() else '脂肪胺'
    return '脂肪胺'


def csd_lookup(db, ik):
    for q, v in (('full', ik), ('b25', ik[:25]), ('b14', ik[:14])):
        r = db.execute('select refcode from K where %s=? limit 1' % q, (v,)).fetchone()
        if r:
            return r[0]
    return None


def rec_fields(row, ik, kind, refcode=None):
    m = Chem.MolFromSmiles(row['smiles'])
    ri = m.GetRingInfo()
    x = OrderedDict()
    x['inchikey'] = ik
    if kind.startswith(('amine', 'd_')):
        x['amine_class'] = cls_amine(MASTER_AM_D[row['胺CAS']]['smiles'])
    x['rings'] = str(len(ri.AtomRings()))
    x['arom_rings'] = str(sum(1 for r in ri.AtomRings()
                              if all(m.GetAtomWithIdx(i).GetIsAromatic() for i in r)))
    x['carbonyls'] = str(len(m.GetSubstructMatches(CO)))
    x['esters'] = str(len(m.GetSubstructMatches(EST)))
    if kind.startswith('d_'):
        x['ester_type'] = kind[2:]
    x['n_nitrogen'] = str(sum(1 for a in m.GetAtoms() if a.GetSymbol() == 'N'))
    x['ortho_sub'] = ortho_flag(MASTER_ALD_D[row['醛CAS']]['smiles'])
    return x, refcode


def main():
    dry = '--dry' in sys.argv
    write = '--write' in sys.argv

    catmap = json.load(open(os.path.join(DATA, 'category_shards.json'), encoding='utf-8'))
    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    stats = json.load(open(os.path.join(DATA, 'stats.json'), encoding='utf-8'))
    pvman = json.load(open(os.path.join(DATA, 'preview', 'manifest.json'), encoding='utf-8'))
    global MASTER_ALD_D, MASTER_AM_D
    MASTER_ALD_D = json.load(open(MASTER_ALD, encoding='utf-8'))
    MASTER_AM_D = json.load(open(MASTER_AM, encoding='utf-8'))

    srcs = {}
    for f in sorted(os.listdir(SRC)):
        if f.endswith('.csv'):
            cat = f.split('_产物库_')[0]
            srcs[cat] = os.path.join(SRC, f)
    print('待入库类别 %d' % len(srcs))

    next_shard = len(man['shards'])
    tasks = []          # (cat, base, mode, kind, rows, target_cats)
    for cat, path in srcs.items():
        if cat not in PLAN:
            print('  !! 未登记类别，跳过:', cat); continue
        base, mode, kind = PLAN[cat]
        rows = list(csv.DictReader(open(path, encoding='utf-8-sig')))
        tasks.append((cat, base, mode, kind, rows))

    # 规划分片
    plan = []           # (shard_no, cat_name, rows)
    grow = []           # (cat_name, existing_shard, rows)
    for cat, base, mode, kind, rows in tasks:
        if mode == 'grow':
            sh = catmap['byCategory'].get(base)
            if not sh or len(sh) != 1:
                print('  !! grow 目标不是单片:', base, sh); continue
            grow.append((base, sh[0], rows))
            continue
        n = (len(rows) + SHARD_MAX - 1) // SHARD_MAX
        for i in range(n):
            chunk = rows[i * SHARD_MAX:(i + 1) * SHARD_MAX]
            name = base if (mode == 'new' and n == 1) else '%s-%d' % (base, i + 1 if mode == 'new' else 4)
            plan.append((next_shard, name, chunk, kind))
            next_shard += 1
    print('新分片 %d 个；就地追加 %d 个库' % (len(plan), len(grow)))
    for sn, name, chunk, kind in plan:
        print('  products.%d.json  %-28s %6d 条 (%s)' % (sn, name, len(chunk), kind))
    for name, sh, rows in grow:
        print('  %-28s 就地 +%d 条 -> %s' % (name, len(rows), sh))

    if dry and not write:
        print('DRY-RUN（未写盘）')
        return 0

    os.makedirs(BK, exist_ok=True)
    for f in ('products.manifest.json', 'category_shards.json', 'stats.json',
              'preview/manifest.json'):
        p = os.path.join(DATA, f)
        b = os.path.join(BK, f.replace('/', '_'))
        if not os.path.exists(b):
            shutil.copy2(p, b)
    for name, sh, rows in grow:
        p = os.path.join(DATA, sh)
        if not os.path.exists(os.path.join(BK, sh)):
            shutil.copy2(p, os.path.join(BK, sh))

    # CSD 去重
    import sqlite3
    db = sqlite3.connect(CSD_DB)
    cache_p = os.path.join(BK, '_csd_cache.json')
    cache = json.load(open(cache_p, encoding='utf-8')) if os.path.exists(cache_p) else {}

    def build_rows(chunk, g, kind):
        out = []
        for i, r in enumerate(chunk):
            ik = cache.get(r['smiles'])
            if ik is None:
                ik = Chem.MolToInchiKey(Chem.MolFromSmiles(r['smiles']))
                cache[r['smiles']] = ik
            out.append((r, ik))
        return out

    total_add = 0
    written = []
    for sn, g, chunk, kind in plan:
        pairs = build_rows(chunk, g, kind)
        rows = []
        for i, (r, ik) in enumerate(pairs):
            rc = csd_lookup(db, ik)
            x, _ = rec_fields(r, ik, kind, rc)
            a = '%s (CAS %s)' % (r['醛名'], r['醛CAS'])
            if r['胺CAS']:
                a += '; %s (CAS %s)' % (r['胺名'], r['胺CAS'])
            rows.append(OrderedDict([
                ('i', '%d_%d' % (sn, i)), ('n', r['中文名']), ('e', r['英文名']),
                ('s', r['smiles']), ('f', r['formula']), ('m', float(r['mw'])),
                ('c', ''), ('g', g), ('k', 'product'),
                ('r', r['类别'] + '_产物库_2026-12-06.csv'),
                ('a', a),
                ('d', ('CSD 全库结构比对：已收录 (%s)' % rc) if rc else 'CSD 全库结构比对未收录'),
                ('x', x), ('o', ''), ('code', make_code(ik)),
            ]))
        blob = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
        p = os.path.join(DATA, 'products.%d.json' % sn)
        with open(p, 'w', encoding='utf-8', newline='') as f:
            f.write(blob)
        with open(os.path.join(DATA, 'fp.%d.bin' % sn), 'wb') as f:
            f.write(fp_bytes([r['s'] for r in rows]))
        written.append((sn, g, len(rows), len(blob.encode('utf-8'))))
        total_add += len(rows)
        print('  写入 products.%d.json  %-28s %6d 条 %5.1f MB'
              % (sn, g, len(rows), len(blob.encode('utf-8')) / 1e6))

    # 就地追加
    grow_delta = {}
    for g, sh, chunk in grow:
        p = os.path.join(DATA, sh)
        rows = json.load(open(p, encoding='utf-8'))
        sn = int(sh.split('.')[1])
        base_i = len(rows)
        for i, r in enumerate(chunk):
            ik = cache.get(r['smiles'])
            if ik is None:
                ik = Chem.MolToInchiKey(Chem.MolFromSmiles(r['smiles']))
                cache[r['smiles']] = ik
            rc = csd_lookup(db, ik)
            x, _ = rec_fields(r, ik, PLAN[r['类别']][2], rc)
            rows.append(OrderedDict([
                ('i', '%d_%d' % (sn, base_i + i)), ('n', r['中文名']), ('e', r['英文名']),
                ('s', r['smiles']), ('f', r['formula']), ('m', float(r['mw'])),
                ('c', ''), ('g', g), ('k', 'product'),
                ('r', r['类别'] + '_产物库_2026-12-06.csv'),
                ('a', '%s (CAS %s)' % (r['醛名'], r['醛CAS'])),
                ('d', ('CSD 全库结构比对：已收录 (%s)' % rc) if rc else 'CSD 全库结构比对未收录'),
                ('x', x), ('o', ''), ('code', make_code(ik)),
            ]))
        blob = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
        with open(p, 'w', encoding='utf-8', newline='') as f:
            f.write(blob)
        with open(os.path.join(DATA, 'fp.%d.bin' % sn), 'wb') as f:
            f.write(fp_bytes([r['s'] for r in rows]))
        grow_delta[sh] = (len(rows), len(blob.encode('utf-8')))
        total_add += len(chunk)
        print('  就地追加 %-22s +%d -> %d 条' % (sh, len(chunk), len(rows)))

    json.dump(cache, open(cache_p, 'w', encoding='utf-8'), ensure_ascii=False)

    # ---- manifest ----
    for sn, g, n, nb in written:
        name = 'products.%d.json' % sn
        man['shards'].append(name)
        man['bytes'].append(nb)
    for sh, (n, nb) in grow_delta.items():
        man['bytes'][man['shards'].index(sh)] = nb
    man['count'] += total_add

    # ---- category_shards ----
    catmap['count'] += total_add
    catmap['shardOrder'] = list(man['shards'])
    off = 0
    new_off, new_cnt = {}, {}
    for name in catmap['shardOrder']:
        sn = int(name.split('.')[1])
        if name in grow_delta:
            c = grow_delta[name][0]
        elif any(name == 'products.%d.json' % s for s, _, _, _ in written):
            c = [n for s, _, n, _ in written if 'products.%d.json' % s == name][0]
        else:
            c = catmap['shardCounts'][name]
        new_off[name] = off
        new_cnt[name] = c
        off += c
    catmap['shardOffsets'] = new_off
    catmap['shardCounts'] = new_cnt
    for sn, g, n, nb in written:
        assert g not in catmap['byCategory'], '类别重名: ' + g
        catmap['byCategory'][g] = ['products.%d.json' % sn]
    for sh, (n, nb) in grow_delta.items():
        for k, v in catmap['byCategory'].items():
            if v == [sh]:
                print('  grow: %s -> %d 条' % (k, n))

    # ---- stats ----
    stats['total'] += total_add
    stats['with_smiles'] += total_add
    stats['n_product'] += len(written)
    newcats = [g for _, g, _, _ in written]
    stats['library_order'] = newcats + [c for c in stats['library_order'] if c not in newcats]
    for sn, g, n, nb in written:
        stats['by_category'][g] = n
    for sh, (n, _) in grow_delta.items():
        for k, v in catmap['byCategory'].items():
            if v == [sh]:
                stats['by_category'][k] = n
    for sn, g, n, nb in written:
        srcname = g.rsplit('-', 1)[0] if g.rsplit('-', 1)[-1].isdigit() else g
        key = srcname + '_产物库_2026-12-06.csv'
        stats['by_library'][key] = stats['by_library'].get(key, 0) + n
    stats['coverage_pct'] = 100.0

    # ---- 预览片 ----
    pvdir = os.path.join(DATA, 'preview')
    os.makedirs(pvdir, exist_ok=True)
    for sn, g, n, nb in written:
        name = 'products.%d.json' % sn
        if nb >= 10 * 1024 * 1024:
            rows = json.load(open(os.path.join(DATA, name), encoding='utf-8'))
            pvn = name.replace('.json', '.pv.json')
            with open(os.path.join(pvdir, pvn), 'w', encoding='utf-8', newline='') as f:
                json.dump(rows[:PV_N], f, ensure_ascii=False, separators=(',', ':'))
            pvman[name] = {'file': pvn, 'n': min(PV_N, len(rows)), 'total': len(rows), 'v': nb}

    if not write:
        print('已写库但未落元数据（无 --write）'); return 0

    json.dump(man, open(os.path.join(DATA, 'products.manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    json.dump(catmap, open(os.path.join(DATA, 'category_shards.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    json.dump(stats, open(os.path.join(DATA, 'stats.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    json.dump(pvman, open(os.path.join(pvdir, 'manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    print('元数据已更新：total=%d，分片 %d，类别 %d'
          % (catmap['count'], len(man['shards']), len(catmap['byCategory'])))
    return 0


if __name__ == '__main__':
    sys.exit(main())
