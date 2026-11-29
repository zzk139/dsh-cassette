# 上线（只用浏览器，不用命令行）

你只需要一个 **GitHub 账号**（免费）。npm 和社区索引都可以以后再说——GitHub 仓库建好，别人就能装了。

---

## 第 1 步：建一个仓库（约 1 分钟）

1. 打开 https://github.com/new
2. **Repository name** 填：`dsh-cassette`
3. 选 **Public**（公开，否则别人装不了）
4. 下面三个勾（Add README / .gitignore / license）**都不要勾**
5. 点绿色按钮 **Create repository**

---

## 第 2 步：把文件传上去（约 2 分钟）

1. 解压 `dsh-cassette-上传用.zip`，得到一个文件夹，里面是 `index.js`、`client.js`、`lib`、`README.md` 等文件
2. 在刚建好的仓库页面，点中间那行蓝字：**uploading an existing file**
3. 打开解压出来的文件夹，**全选里面的所有内容**（Ctrl+A），拖进浏览器的上传框
4. 等文件列表出现后，往下滚，点绿色按钮 **Commit changes**

> 拖不进去就用 "choose your files" 逐个选。`.github` 和 `.gitignore` 这类带点的文件如果被跳过，不影响使用。

---

## 第 3 步：完成 ✅

现在别人已经可以装了。把这条命令发给任何 DSH 用户：

```bash
dsh plugin --profile <他的 profile> add github:你的GitHub用户名/dsh-cassette
```

在 DSH 的 **设置 → 插件 → 添加插件** 里粘贴
`github:你的GitHub用户名/dsh-cassette` 也可以。

---

## 可选 A：发到 npm（让别人能 `add dsh-cassette`）

需要：一个 npm 账号（https://www.npmjs.com/signup，免费）。
不需要：懂命令行——但这一步确实要开一个终端。

```bash
cd dsh-cassette
npm login      # 输入用户名 / 密码 / 邮箱验证码
npm publish    # 包名 dsh-cassette 已确认可用
```

发成功后：

```bash
npm view dsh-cassette version     # 应该显示 0.8.0
dsh plugin --profile <profile> add dsh-cassette
```

---

## 可选 B：提交到插件社区索引

1. 打开 https://github.com/awesome-dsh-plugin/awesome-dsh-plugin
2. 右上角 **Fork** → 得到你自己的一份
3. 在你 fork 的仓库里点 **Add file → Create new file**
4. 文件名填：`zzk139__dsh-cassette.yml`
5. 内容：把 `community-entry.yml` 整个复制进去（账号已填好，`url` / `name` 都指向 `zzk139/dsh-cassette`）
6. 下面点 **Commit changes**
7. 回到你 fork 的仓库首页，点 **Contribute → Open pull request**，标题写 `Add dsh-cassette`，提交

合并后会自动出现在 https://awesome-dsh-plugin.com 和 DSH 插件市场里。

---

## 卡住了怎么办

把**报错的原文**或者**当前页面截图**发给我，我接着改。第 1、2 步是纯点鼠标，卡住通常是：

| 现象 | 原因 |
|---|---|
| 按钮是灰的 | 仓库名没填，或者没选 Public |
| 拖进去没反应 | 浏览器的上传框要点一下再拖 |
| 提示文件太大 | 不会，这个包只有 63 KB |
