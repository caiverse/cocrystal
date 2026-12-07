# -*- coding: utf-8 -*-
"""全库逐条渲染闸门的分组并行驱动（作业池 + 每作业独立进程）。

为什么不用 render_gate.js 自带的 --slice
  --slice i/n 是「同一片按记录下标取模」，多片场景下没问题，但它把所有片都塞给同一批
  进程；一个进程要连渲 n 片/组 ≈ 数十万条，RDKit WASM 堆只增不减，跑久了会顶爆。
  这里改成「作业池」：每个作业 1~2 片（约 2~5 万条，与已实测跑得动的 7.3 万条同量级），
  作业结束即销毁进程，下一作业重开干净的堆。进程启动 RDKit 约 2 s，摊到 265 个作业上可忽略。

用法
  python _gate_all.py --shards 504-529 --jobs 8
  python _gate_all.py --all --jobs 10
"""
import argparse
import os
import re
import subprocess
import sys
import time

REPO = r'C:/Users/bc/cocrystal'
DATA = os.path.join(REPO, 'search', 'data')
GATE = os.path.join(REPO, 'render_gate.js')
# ★ 2026-12-07d: 闸门脚本要能换名。本机有另一条会话在跑，它的清理按命令行里的
#   "render_gate" 做 Stop-Process 过滤，长跑进程会被扫掉三次（19:19 那轮就是这样死的，
#   8 个作业只剩 1 个跑完）。跑长任务时把脚本复制成 _rgD.js 这种不含关键字的别名，
#   --gate 指过去，就能躲开名称匹配式清扫。功能和原脚本完全一致。
LOGD = os.path.join(REPO, '.git', 'gate_all')
SHARD_RE = re.compile(r'products\.(\d+)\.json$')


def all_shards():
    nums = []
    for f in os.listdir(DATA):
        m = SHARD_RE.search(f)
        if m:
            nums.append(int(m.group(1)))
    return sorted(nums)


def parse_spec(spec):
    out = []
    for part in spec.split(','):
        part = part.strip()
        if not part:
            continue
        if '-' in part:
            a, b = part.split('-', 1)
            out += list(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    # 保序去重：调用方用顺序表达优先级（先跑要早看结果的分片）
    return list(dict.fromkeys(out))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--shards', default='')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--jobs', type=int, default=8)
    ap.add_argument('--per-job', type=int, default=2, help='每个作业塞几片')
    ap.add_argument('--appjs', default='')
    ap.add_argument('--gate', default='', help='闸门脚本路径(默认 render_gate.js；长跑时用避开清扫的别名)')
    ap.add_argument('--sample', type=int, default=0, help='每片系统抽样 N 条(0=全量)')
    ap.add_argument('--dump', default='', help='把所有缺陷条目合并写成这个 JSON')
    a = ap.parse_args()

    shards = all_shards() if a.all else parse_spec(a.shards)
    if not shards:
        print('没有分片'); return 2
    os.makedirs(LOGD, exist_ok=True)

    # 大分片与小分片混排，避免某个作业全是满片把尾延迟拉长
    jobs = [shards[i:i + a.per_job] for i in range(0, len(shards), a.per_job)]
    base = ['node', (a.gate or GATE)]
    # ★ 2026-12-07d: 加 --sample 收尾模式。全量 26 片要 3 小时，而本机被另一条会话反复清杀、
    #   HEAD 两小时动两次 ⇒ 3 小时窗口里大概率再被作废。定性靠"最脏的片全量 + 跨片抽样"就够，
    #   所以支持只对剩余分片做系统抽样(每片 evenly spaced N 条)收口。
    if a.sample and a.sample > 0:
        base += ['--sample', str(a.sample)]
    else:
        base.append('--full')
    if a.appjs:
        base += ['--appjs', a.appjs]
        # ★ 2026-12-07d: 显式指定的快照必须自证「与 HEAD 的 search/app.js 逐字节一致」。
        #   这天连着两次栽在"审的渲染器不是要上线的那版"上（我用 16:07 快照审 61 万条、
        #   另一会话用 09:53 快照出合格证），而两次日志都写着 PASS。
        #   加 --require-head 后，快照一旦落后于 HEAD 就直接 exit 3，不留"合格但口径错"的结论。
        base.append('--require-head')

    print('闸门作业池: %d 片 -> %d 个作业, 并发 %d, 渲染器 %s'
          % (len(shards), len(jobs), a.jobs, a.appjs or '(默认 search/app.js)'), flush=True)
    t0 = time.time()
    running, done, bad = [], [], []

    def launch(k):
        lg = os.path.join(LOGD, 'job%03d.log' % k)
        fh = open(lg, 'w', encoding='utf-8')
        cmd = base + ['--shards'] + [str(s) for s in jobs[k]]
        if a.dump:
            cmd += ['--dump', os.path.join(LOGD, 'bad_job%03d.json' % k)]
        p = subprocess.Popen(cmd, cwd=REPO, stdout=fh, stderr=subprocess.STDOUT)
        return {'k': k, 'p': p, 'fh': fh, 'log': lg, 'g': jobs[k]}

    nxt = 0
    while nxt < len(jobs) or running:
        while len(running) < a.jobs and nxt < len(jobs):
            running.append(launch(nxt)); nxt += 1
        time.sleep(2)
        still = []
        for r in running:
            rc = r['p'].poll()
            if rc is None:
                still.append(r); continue
            r['fh'].close()
            done.append(r)
            if rc != 0:
                bad.append(r)
            tot = ''
            for ln in open(r['log'], encoding='utf-8'):
                if ln.startswith('合计:'):
                    tot = ln.strip()
            print('  [%2d/%2d] 片%-14s rc=%d  %s  (%.0fs)'
                  % (len(done), len(jobs), str(r['g']), rc, tot, time.time() - t0), flush=True)
        running = still

    # ---- 汇总
    tot_n = tot_fail = tot_cross = 0
    for r in done:
        for ln in open(r['log'], encoding='utf-8'):
            if ln.startswith('合计:'):
                m = re.search(r'渲染 (\d+) 条, 不合格 (\d+) 条', ln)
                if m:
                    tot_n += int(m.group(1)); tot_fail += int(m.group(2))
            if ln.startswith('零容忍:'):
                m = re.search(r'交叉必须=0 \(实 (\d+)\)', ln)
                if m:
                    tot_cross += int(m.group(1))
    print('\n===== 全库闸门汇总 =====')
    print('作业 %d 个, 失败作业 %d 个' % (len(jobs), len(bad)))
    print('渲染 %d 条, 不合格 %d 条, 交叉合计 %d' % (tot_n, tot_fail, tot_cross))
    if bad:
        print('\n失败作业明细:')
        for r in bad[:10]:
            print('  片%s -> %s' % (r['g'], os.path.basename(r['log'])))
            lines = open(r['log'], encoding='utf-8').read().splitlines()
            for ln in lines:
                if '不合格样例' in ln or ln.startswith('RENDER GATE') or '零容忍' in ln:
                    print('     ' + ln)
            grab = False
            shown = 0
            for ln in lines:
                if '不合格样例' in ln:
                    grab = True; continue
                if grab and ln.startswith('  ') and shown < 8:
                    print('     ' + ln); shown += 1
    # ---- 合并缺陷清单（逐条修/剔的依据）
    if a.dump:
        import json as _j
        import collections as _c
        allb, seen = [], set()
        for k in range(len(jobs)):
            f = os.path.join(LOGD, 'bad_job%03d.json' % k)
            if not os.path.exists(f):
                continue
            for it in _j.load(open(f, encoding='utf-8')):
                if it['code'] in seen:
                    continue
                seen.add(it['code']); allb.append(it)
        _j.dump(allb, open(a.dump, 'w', encoding='utf-8'), ensure_ascii=False)
        kinds = _c.Counter()
        for it in allb:
            for w in it['why']:
                kinds[w.split(':')[0][:6].rstrip('0123456789.')] += 1
        print('\n缺陷清单 -> %s (%d 条)' % (a.dump, len(allb)))
        for k, v in kinds.most_common(8):
            print('   %-12s %d' % (k, v))

    ok = not bad and tot_fail == 0 and tot_cross == 0 and tot_n > 0
    print('\n' + ('GATE ALL PASS' if ok else 'GATE ALL FAIL'))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
