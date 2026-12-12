# 跨海斜拉桥 · 三万点索力滑块回放控制台

单机版斜拉索力高频回放前端 + 限载指令服务。零依赖、零构建步骤，三万点高频时序在
启服当即于内存中确定性生成，**不会**写入任何数据文件或编译产物。

## 运行

```bash
node server.js            # 默认 http://0.0.0.0:5170
PORT=8080 node server.js  # 自定义端口
node scripts/smoke-check.mjs   # 无依赖自检：数据 + 限载服务
```

## 结构

| 路径 | 职责 |
| --- | --- |
| `server.js` | HTTP 服务：启服时构建数据、静态资源、时序 / 限载 API |
| `src/data.js` | 确定性索力时序生成器（内嵌预设尖峰 / 骤降谷值） |
| `src/restriction.js` | 限载指令服务：换版续签、过期拒收、闸机 / 分流核查、首笔封存 |
| `public/index.html` | 首屏骨架（主跨概览 + 回放工作台容器） |
| `public/app.js` | 冷开概览、按需加载、拖拽 / 缩放交互 |
| `public/chart-core.js` | **按需**加载的抽稀绘图套件（等宽分桶包络法） |

## 四项硬要求的实现要点

1. **三万点高频拖动顺滑** —— 可见段按像素列做等宽分桶包络（min/max），每帧
   O(可见采样 + 桶数)，复用 scratch 缓冲避免每帧分配；拖拽渲染用 rAF 合并，
   只画最新目标。实测整幅同步重绘 p90 远低于 18 ms。
2. **极值 100% 保留** —— 等宽分桶包络在任意缩放级别取桶内真实 min/max，数学上
   不漏任何尖峰 / 谷值；预设极值另以显式标点钉回，横轴刻度与标点共用
   `xForIndex` 映射，切组 / 缩放始终对齐。
3. **松手零偏** —— 所有渲染读取同一 `targetIndex`；释放时 `commit()` 同步置位、
   自增 epoch 并取消待执行帧；已排队但过期的 rAF 因 epoch 不符直接丢弃，画面与
   数值读卡钉死在末次目标时刻。
4. **切组 / 缩放标点与刻度吻合** —— 标点、刻度、曲线共用同一窗口与 x 映射，
   切换索组或改时间窗时同步重算。

## 限载指令服务语义

输入定版告警 `{ spanCode, groupCode, peakTension, revision }`：

- 闸机闭锁 → `GATE_CLOSED` 拒发
- 分流额度告罄（或不足峰值所需车道）→ `DIVERSION_EXHAUSTED` 拒发
- 邻跨闸开且车道富余 → 照常出令
- 新 `revision` → 重签新令；迟到的旧 `revision` → `STALE_REVISION` 拒收且不改状态
- 每条告警的**首笔限载令永久封存**，签名与内容不可篡改

### API 摘要

```
GET  /api/health
GET  /api/overview                 # 冷开仅取概览（不含时序）
GET  /api/series/:groupCode        # ?from=&to= 可选切片
GET  /api/restriction/spans
POST /api/restriction/configure    # { spanCode, open?, diversionLanes? }
POST /api/restriction/alerts       # { spanCode, groupCode, peakTension, revision }
GET  /api/restriction/alerts?spanCode=&groupCode=
GET  /api/restriction/orders
```

## 首包 / 性能预算

冷开仅加载 `index.html + styles.css + app.js`（原始合计约 20 KB，gzip 约 6 KB，
远低于 132 KB）；`chart-core.js` 仅在进入工作台时按需拉取。

> 注：仓库内仅含源码，`node_modules/`、构建产物与运行时数据均被 `.gitignore`
> 排除，运行期也不落盘。
