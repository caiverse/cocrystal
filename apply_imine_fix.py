# -*- coding: utf-8 -*-
"""把 fix_imine_site 的变换结果落盘：改 s/code，重建受影响分片的 fp，同步 manifest.bytes。

幂等：已改过的分片再跑会命中 0 条，跳过写入；manifest.bytes 一律按磁盘实际字节回填。
只动 s 与 code；n/e/f/m/a/d 一律不变（同分异构，名字本就正确）。
"""
import os, sys, json, struct, shutil, datetime
from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fix_imine_site import transform, DATA, REPORT, make_code

RDLogger.DisableLog('rdApp.*')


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
    write = '--write' in sys.argv
    rep = json.load(open(REPORT, encoding='utf-8'))

    fix = {}
    shards = set()
    for r in rep['rows']:
        nsmi, why = transform(r['s'])
        if nsmi is None:
            print('ABORT transform fail', r['code'], why)
            return 1
        ik = Chem.MolToInchiKey(Chem.MolFromSmiles(nsmi))
        fix[r['code']] = (nsmi, make_code(ik))
        shards.add(os.path.basename(r['shard']))
    print('计划 %d 条 / %d 分片' % (len(fix), len(shards)))

    if not write:
        print('DRY-RUN')
        return 0

    bk = None
    for d in sorted(os.listdir(DATA)):
        if d.startswith('_backup_iminefix_'):
            bk = os.path.join(DATA, d)
    if bk is None:
        bk = os.path.join(DATA, '_backup_iminefix_' + datetime.datetime.now().strftime('%Y%m%d_%H%M%S'))
        os.makedirs(bk, exist_ok=True)
    print('备份目录', bk)

    for sn in sorted(shards):
        p = os.path.join(DATA, sn)
        rows = json.load(open(p, encoding='utf-8'))
        hit = [(i, r) for i, r in enumerate(rows) if r.get('code') in fix]
        if not hit:
            print('  %-22s 已是目标状态' % sn)
            continue
        if not os.path.exists(os.path.join(bk, sn)):
            shutil.copy2(p, os.path.join(bk, sn))
        for i, row in hit:
            nsmi, ncode = fix[row['code']]
            row['s'] = nsmi
            row['code'] = ncode
        blob = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
        with open(p, 'w', encoding='utf-8', newline='') as f:
            f.write(blob)
        fpname = 'fp.' + sn.split('.')[1] + '.bin'
        fpp = os.path.join(DATA, fpname)
        if os.path.exists(fpp):
            if not os.path.exists(os.path.join(bk, fpname)):
                shutil.copy2(fpp, os.path.join(bk, fpname))
            with open(fpp, 'wb') as f:
                f.write(fp_bytes([r.get('s') or '' for r in rows]))
        print('  %-22s 改 %3d 条  bytes=%d' % (sn, len(hit), len(blob.encode('utf-8'))))

    # manifest.bytes 按磁盘实际字节全量回填（受影响分片）
    mp = os.path.join(DATA, 'products.manifest.json')
    manifest = json.load(open(mp, encoding='utf-8'))
    idx = {n: i for i, n in enumerate(manifest['shards'])}
    nfix = 0
    for sn in sorted(shards):
        p = os.path.join(DATA, sn)
        b = os.path.getsize(p)
        if sn in idx and manifest['bytes'][idx[sn]] != b:
            manifest['bytes'][idx[sn]] = b
            nfix += 1
    with open(mp, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print('manifest.bytes 更新 %d 处' % nfix)
    return 0


if __name__ == '__main__':
    sys.exit(main())
