# -*- coding: utf-8 -*-
"""命名机械修复 v2（2026-12-04）

R1  相邻同取代基重复位次前缀： 1-甲基-2-甲基-  ->  1,2-二甲基-
    （中英文各一套；仅合并「位次各不相同且为空闲单一位次」的相邻同文本组）
R2  英文/中文缺括号：          1-4-chlorophenyl-  ->  1-(4-chlorophenyl)-
                              1-3-溴-4-甲基苯基- ->  1-(3-溴-4-甲基苯基)-

安全策略：
  * 深度 0 的 '-' 切分 token，括号/方括号内的 '-' 不动
  * 合并前后做 (位次,取代基文本) 多重集往返核验，任何不等的记录整体回滚
  * 逐分片原子写 os.replace，写完立即同步 manifest bytes
  * 幂等：再跑一次无变化
"""
import json, os, re, sys, collections

BASE = r'C:/Users/bc/cocrystal/search/data'
LOC = re.compile(r'^\d+(?:,\d+)*$')

CN_MUL = {2: '二', 3: '三', 4: '四', 5: '五', 6: '六'}
EN_MUL = {2: 'di', 3: 'tri', 4: 'tetra', 5: 'penta', 6: 'hexa'}

# ---------- token 工具 ----------

def split_top(s):
    out, buf, d = [], [], 0
    for ch in s:
        if ch in '([':
            d += 1
        elif ch in ')]':
            d -= 1
        if ch == '-' and d == 0:
            out.append(''.join(buf)); buf = []
        else:
            buf.append(ch)
    out.append(''.join(buf))
    return out


LEAD_LOC = re.compile(r'^(.+?\s)(\d+(?:,\d+)*)$')
SEP = '\x01'


def split_top_en(s):
    """额外把 'ethyl 1' 这类「词+空格+位次」拆成两个 token，便于识别首位取代基"""
    out = []
    for t in split_top(s):
        m = LEAD_LOC.match(t)
        if m:
            out.append(m.group(1).rstrip() + SEP)
            out.append(m.group(2))
        else:
            out.append(t)
    return out


def join_tokens(toks):
    return '-'.join(toks).replace(SEP + '-', ' ')


def is_loc(t):
    return bool(LOC.match(t))


def groups(tokens):
    """-> [(loclist, text, start, end)]  start/end 为 token 下标（左闭右开）"""
    out, i, n = [], 0, len(tokens)
    while i < n:
        if is_loc(tokens[i]):
            j = i + 1
            buf = []
            while j < n and not is_loc(tokens[j]):
                buf.append(tokens[j]); j += 1
            out.append(([x for x in tokens[i].split(',')], '-'.join(buf), i, j))
            i = j
        else:
            i += 1
    return out


def expand(gs):
    """展开成 Counter{(loc, text)}"""
    c = collections.Counter()
    for locs, text, _, _ in gs:
        t = strip_mul(text)
        if len(set(locs)) == 1:      # 7,7-二甲基 -> 两个 geminal
            for _ in locs:
                c[(locs[0], t)] += 1
        else:
            for L in locs:
                c[(L, t)] += 1
    return c


def strip_mul(text):
    """去掉文本自带的数目前缀（di/三 等），便于比较"""
    for m in ('tetra', 'penta', 'hexa', 'tri', 'di'):
        if text.startswith(m) and len(text) > len(m):
            return text[len(m):]
    for m in ('二', '三', '四', '五', '六'):
        if text.startswith(m) and len(text) > len(m):
            return text[len(m):]
    return text


# ---------- R1：相邻同文本合并 ----------

def merge_adjacent(tokens, zh=True):
    gs = groups(tokens)
    if len(gs) < 2:
        return tokens, 0
    mult = CN_MUL if zh else EN_MUL
    out, i, changed = [], 0, 0
    while i < len(gs):
        locs, text, s, e = gs[i]
        if not text or text[0] in '([' or len(set(locs)) != 1:
            out.extend(tokens[s:e]); i += 1; continue
        run = [gs[i]]
        j = i + 1
        while j < len(gs):
            l2, t2, s2, e2 = gs[j]
            if (t2 == text and len(set(l2)) == 1 and e == s2):
                run.append(gs[j]); e = e2; j += 1
            else:
                break
        base = strip_mul(text).lstrip('-')
        allloc = [r[0][0] for r in run]
        if len(run) >= 2 and len(set(allloc)) == len(allloc) and base:
            # 全部合并 → 拆成「位次」「文本」两个 token
            newtext = mult.get(len(run), str(len(run))) + base
            out.append(','.join(allloc)); out.append(newtext)
            changed += len(run) - 1
        else:
            # 不合并：只原样吐出当前组
            out.extend(tokens[gs[i][2]:gs[i][3]])
        i = j if len(run) >= 2 and len(set(allloc)) == len(allloc) and base else i + 1
    return out, changed


# ---------- R2：缺括号 ----------

BAD_TAIL = ('酸', '酯', '肼', '酮', '腈', '酚', '酐')

CN_RING = ('苯', '吡啶', '嘧啶', '哒嗪', '吡嗪', '三嗪', '萘', '喹啉', '异喹啉',
           '菲咯啉', '呋喃', '噻吩', '吡咯', '吡唑', '咪唑', '噁唑', '噻唑', '三唑',
           '四唑', '吲哚', '环', '噻二唑', '噁二唑', '吖啶', '香豆素', '噻咯', '硅')
EN_RING = ('phenyl', 'pyridin', 'pyrimidin', 'pyridazin', 'pyrazin', 'triazin',
           'naphthalen', 'quinolin', 'isoquinolin', 'phenanthrolin', 'fur', 'thiophen',
           'pyrrol', 'pyrazol', 'imidazol', 'oxazol', 'thiazol', 'triazol', 'tetrazol',
           'indol', 'benz', 'cyclo', 'thiadiazol', 'oxadiazol', 'xanthen', 'coumarin',
           'acridin', 'silan', 'phosphol')


def wrap_missing(tokens, zh=True):
    """locant 组文本为空且下一 token 亦为位次 -> 收拢到第一个以 基/yl 结尾的 token"""
    out, i, n, changed = [], 0, len(tokens), 0
    while i < n:
        t = tokens[i]
        if is_loc(t) and i + 1 < n and is_loc(tokens[i + 1]):
            k = i + 1
            term = None
            bad = False
            while k < n:
                tk = tokens[k]
                if zh:
                    # 单独的「基」token 只有紧跟位次时才算环名结尾（…-2-基）
                    if (tk.endswith('基') and len(tk) > 1) or (tk == '基' and k > i + 1 and is_loc(tokens[k - 1])):
                        cand = '-'.join(tokens[i + 1:k + 1])
                        if any(r in cand for r in CN_RING):
                            term = k; break
                        bad = True; break
                    if tk.endswith(BAD_TAIL):
                        bad = True; break
                else:
                    if re.search(r'(?:yl|phenyl|sulfonyl|oyl)$', tk):
                        cand = '-'.join(tokens[i + 1:k + 1])
                        if any(r in cand for r in EN_RING):
                            term = k; break
                        bad = True; break
                    if re.search(r'(?:acid|ester|hydrazide|amine|nitrile|carboxamide)$', tk):
                        bad = True; break
                k += 1
            if term is not None and not bad and term > i:
                inner = '-'.join(tokens[i + 1:term + 1])
                lb, rb = ('[', ']') if '(' in inner else ('(', ')')
                out.append(t + '-' + lb + inner + rb)
                changed += 1
                i = term + 1
                continue
        out.append(t); i += 1
    return out, changed


# ---------- R1X：拆开 A,B-di(基团) ----------

EN_MUL_REV = {'di': 2, 'tri': 3, 'tetra': 4, 'penta': 5, 'hexa': 6}
CN_MUL_REV = {'二': 2, '三': 3, '四': 4, '五': 5, '六': 6}


def _balanced_head(t):
    """若 t 以 '(' 或 '[' 开头且整体配平，返回 (左括号, 内容)"""
    lb = t[0]
    rb = ')' if lb == '(' else ']'
    if not t.endswith(rb):
        return None
    d = 0
    for k, ch in enumerate(t):
        if ch in '([':
            d += 1
        elif ch in ')]':
            d -= 1
            if d == 0 and k != len(t) - 1:
                return None
    return lb, t[1:-1]


def unmerge_mul(tokens, zh=True):
    rev = CN_MUL_REV if zh else EN_MUL_REV
    out, i, changed = [], 0, 0
    while i < len(tokens):
        t = tokens[i]
        if is_loc(t) and len(t.split(',')) > 1 and i + 1 < len(tokens):
            nxt = tokens[i + 1]
            for pre, n in rev.items():
                if nxt.startswith(pre):
                    rest = nxt[len(pre):]
                    if rest and rest[0] in '([':
                        if n < 100 and _balanced_head(rest):
                            locs = sorted(t.split(','), key=int)
                            if len(locs) == n:
                                for L in locs:
                                    out.append(L); out.append(rest)
                                changed += len(locs) - 1
                                i += 2
                                break
            else:
                out.append(t); i += 1
            continue
        out.append(t); i += 1
    return out, changed


# ---------- 主流程 ----------

def fix_pair(n, e):
    """返回 (new_n, new_e, notes)"""
    notes = []
    # --- 中文 ---
    toks = split_top(n)
    toks, cx = unmerge_mul(toks, zh=True)
    if cx:
        notes.append('R1Xcn=%d' % cx)
    g0 = groups(toks)
    m0 = expand(g0)
    toks2, c1 = merge_adjacent(toks, zh=True)
    if c1:
        m1 = expand(groups(toks2))
        if m0 == m1:
            toks = toks2; notes.append('R1cn=%d' % c1)
        else:
            notes.append('R1cn_ABORT')
    toks3, c2 = wrap_missing(toks, zh=True)
    if c2:
        toks = toks3; notes.append('R2cn=%d' % c2)
    n2 = join_tokens(toks)

    # --- 英文 ---
    toks = split_top_en(e)
    toks, cx = unmerge_mul(toks, zh=False)
    if cx:
        notes.append('R1Xen=%d' % cx)
    g0 = groups(toks)
    m0 = expand(g0)
    toks2, c1 = merge_adjacent(toks, zh=False)
    if c1:
        m1 = expand(groups(toks2))
        if m0 == m1:
            toks = toks2; notes.append('R1en=%d' % c1)
        else:
            notes.append('R1en_ABORT')
    toks3, c2 = wrap_missing(toks, zh=False)
    if c2:
        toks = toks3; notes.append('R2en=%d' % c2)
    e2 = join_tokens(toks)
    return n2, e2, notes


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    tot = collections.Counter()
    nrec = 0
    aborts = []
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            n2, e2, notes = fix_pair(r.get('n', ''), r.get('e', ''))
            if any('ABORT' in x for x in notes):
                aborts.append((sh, r.get('i'), r.get('n'), notes))
            if n2 != r.get('n') or e2 != r.get('e'):
                dirty += 1
                for x in notes:
                    tot[x.split('=')[0]] += 1
                if apply:
                    r['n'] = n2; r['e'] = e2
        if dirty:
            nrec += dirty
            print('%-22s dirty %d' % (sh, dirty))
            if apply:
                tmp = p + '.tmp'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
                os.replace(tmp, p)
                man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('--- 规则命中 ---')
    for k, v in tot.most_common():
        print('  %-10s %d' % (k, v))
    print('改动记录 %d' % nrec)
    if aborts:
        print('往返核验回滚 %d 条：' % len(aborts))
        for a in aborts[:8]:
            print('   ', a[0], a[1], a[2][:90], a[3])
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已同步')


if __name__ == '__main__':
    main(apply=('--apply' in sys.argv))
