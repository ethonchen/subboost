# SubBoost CLI

把多个机场订阅合并成一份 Clash/Mihomo YAML。CLI 使用 SubBoost 原有的订阅解析器、模板和配置生成器。运行时只需要一个 Linux 可执行文件，无需安装 Node.js、Bun、Docker 或数据库。

## 下载和使用

在 [GitHub Releases](https://github.com/ethonchen/subboost/releases) 下载与你的机器架构对应的文件。Linux 的 `x86_64` 选 `subboost-linux-amd64`，`aarch64` 选 `subboost-linux-arm64`。这两个文件适用于使用 glibc 的 Linux 发行版。

```bash
chmod +x ./subboost-linux-amd64
./subboost-linux-amd64 \
  -s 'https://airport-a.example/subscribe?token=YOUR_TOKEN' \
  -s 'https://airport-b.example/subscribe?token=YOUR_TOKEN' \
  -t standard -o config.yaml
```

要在节点名中标记机场，在各自的订阅地址后加 `--prefix` 或 `-p`。例如，机场 A 的「香港 01」会显示为「[机场A]香港 01」。前缀只应用于前面的那个 `-s` 或 `-i`。

```bash
./subboost-linux-amd64 \
  -s 'https://airport-a.example/subscribe?token=YOUR_TOKEN' -p '机场A' \
  -s 'https://airport-b.example/subscribe?token=YOUR_TOKEN' -p '机场B' \
  -t standard -o config.yaml
```

`-t` 支持 `minimal`、`standard`（默认）、`full`，也接受 SubBoost 导出的 `subboost-template-config/v1` JSON 文件。可以用 `--export-template` 生成一份可编辑的模板。

```bash
./subboost-linux-amd64 --export-template standard -o my-template.json
./subboost-linux-amd64 -s 'https://airport.example/subscribe' -t my-template.json -o config.yaml
```

本地订阅用 `-i`，可与 `-s` 混用。支持原解析器识别的订阅内容，包括 Clash YAML 的内联节点、Base64 节点列表和节点链接。使用 `-i -` 从标准输入读订阅内容。省略 `-o` 时，生成的配置写到标准输出。某个订阅获取失败或没有可用节点时，命令以非零状态退出，保留原输出文件。

## 从源码构建

在仓库根目录用 Node.js 24 和 Bun 1.4.5 构建。Bun 的运行时会打包进可执行文件。

```bash
npm ci --workspace @subboost/core --omit=dev --ignore-scripts
bun build --compile --target=bun-linux-x64 ./cli/main.ts --outfile ./dist/subboost-linux-amd64
node ./cli/smoke.mjs ./dist/subboost-linux-amd64
```

构建 ARM64 用 `--target=bun-linux-arm64`。SubBoost 的许可见根目录 [LICENSE](../LICENSE)。Bun 运行时的许可和第三方声明见 [Bun 源码](https://github.com/oven-sh/bun/tree/bun-v1.4.5#license)。
