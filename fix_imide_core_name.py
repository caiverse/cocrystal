#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""修正「酰亚胺」库母核命名：吡啶/吡嗪二甲酸酐产物被一律写成 1H-异吲哚-1,3(2H)-二酮。

异吲哚 = 苯并五元酰亚胺；吡啶/吡嗪并的对应母核是 1H-吡咯并[3,4-x]吡啶/吡嗪-5,7(6H)-二酮。
只改 a 字段能指明酸酐的记录，含空片段残名 N-(苯甲醛,3-氨基-) 一并补齐。
"""
import json, os, re, shutil, time

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')
MAP = {
    '2,3-吡啶二甲酸酐': ('1H-吡咯并[3,4-b]吡啶-5,7(6H)-二酮', '1H-pyrrolo[3,4-b]pyridine-5,7(6H)-dione'),
    '3,4-吡啶二甲酸酐': ('1H-吡咯并[3,4-c]吡啶-5,7(6H)-二酮', '1H-pyrrolo[3,4-c]pyridine-5,7(6H)-dione'),
    '2,3-吡嗪二甲酸酐': ('1H-吡咯并[3,4-b]吡嗪-5,7(6H)-二酮', '1H-pyrrolo[3,4-b]pyrazine-5,7(6H)-dione'),
}
OLD_ZH = '1H-异吲哚-1,3(2H)-二酮'
OLD_EN = '1H-isoindole-1,3(2H)-dione'
BROKEN_ZH = 'N-(苯甲醛,3-氨基-)-'
BROKEN_EN = 'N-(benzaldehyde, 3-amino-)-'


def main():
    files = [p for p in os.listdir(DATA) if re.fullmatch(r'products\.\d+\.json', p)]
    bak = os.path.join(DATA, '_backup_imide_%s' % time.strftime('%Y%m%d_%H%M%S'))
    os.makedirs(bak, exist_ok=True)
    tot = 0
    for fn in sorted(files, key=lambda x: int(re.findall(r'\d+', x)[0])):
        p = os.path.join(DATA, fn)
        rs = json.load(open(p, encoding='utf-8'))
        ch = 0
        for r in rs:
            a = r.get('a', '') or ''
            hit = next((k for k in MAP if k in a), None)
            if not hit:
                continue
            zh, en = MAP[hit]
            n, e = r['n'], r['e']
            n2 = n.replace(OLD_ZH, zh).replace(BROKEN_ZH, 'N-(3-甲酰基苯基)-')
            e2 = e.replace(OLD_EN, en).replace(BROKEN_EN, 'N-(3-formylphenyl)-')
            if (n2, e2) != (n, e):
                r['n'], r['e'] = n2, e2
                ch += 1
        if ch:
            shutil.copy2(p, os.path.join(bak, fn))
            with open(p, 'w', encoding='utf-8') as f:
                json.dump(rs, f, ensure_ascii=False, separators=(',', ':'))
            print('%s 改 %d 条' % (fn, ch))
            tot += ch
    print('合计 %d 条；备份 -> %s' % (tot, bak))


if __name__ == '__main__':
    main()
