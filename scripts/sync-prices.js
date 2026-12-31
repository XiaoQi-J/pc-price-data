// 价格同步脚本：飞书多维表格 -> prices.json
// 运行环境：Node 18+（无需第三方依赖）
// 环境变量：FEISHU_APP_ID / FEISHU_APP_SECRET / BITABLE_APP_TOKEN / BITABLE_TABLE_ID
// 可选：CATEGORY（分类，默认 cpu）、OUT_FILE（输出路径）、GITHUB_OUTPUT（Actions 用）
// 说明：只输出 id / price / pkgPrices / status，不输出名称、图片、规格

const fs = require('fs')
const path = require('path')

const API = 'https://open.feishu.cn/open-apis'
const APP_ID = process.env.FEISHU_APP_ID
const APP_SECRET = process.env.FEISHU_APP_SECRET
const APP_TOKEN = process.env.BITABLE_APP_TOKEN
const TABLE_ID = process.env.BITABLE_TABLE_ID
const CATEGORY = (process.env.CATEGORY || 'cpu').toLowerCase()
const OUT_FILE = process.env.OUT_FILE || path.join(process.cwd(), 'data', 'exports', 'prices.json')

const fail = (msg) => {
	console.error('❌ ' + msg)
	process.exit(1)
}

// 统一取数字：飞书数字列返回字符串（"3085"），统一转 Number
const num = (v) => {
	if (v === null || v === undefined || v === '') return 0
	const n = Number(typeof v === 'object' ? JSON.stringify(v) : v)
	return isFinite(n) ? n : NaN
}

// 勾选/单选/文本统一转 1 或 0
const flag = (v) => {
	if (typeof v === 'boolean') return v ? 1 : 0
	if (typeof v === 'number') return v > 0 ? 1 : 0
	const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
	if (['1', 'true', '是', '上架', '已上架', 'yes'].includes(s)) return 1
	return 0
}

// 文本字段可能返回 [{text}] 数组
const text = (v) => {
	if (v === null || v === undefined) return ''
	if (Array.isArray(v)) return v.map(x => (x && x.text) || '').join('').trim()
	if (typeof v === 'object') return String(v.text || v.name || '').trim()
	return String(v).trim()
}

async function post(url, body) {
	const res = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
		body: JSON.stringify(body)
	})
	return res.json()
}

async function get(url, token) {
	const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
	return res.json()
}

async function main() {
	if (!APP_ID || !APP_SECRET) fail('缺少 FEISHU_APP_ID / FEISHU_APP_SECRET')
	if (!APP_TOKEN || !TABLE_ID) fail('缺少 BITABLE_APP_TOKEN / BITABLE_TABLE_ID')

	// 1. 取 tenant_access_token
	const auth = await post(`${API}/auth/v3/tenant_access_token/internal`, {
		app_id: APP_ID,
		app_secret: APP_SECRET
	})
	if (!auth.tenant_access_token) fail(`取 token 失败: ${auth.code} ${auth.msg}`)

	// 2. 分页拉全表
	let items = []
	let pageToken = ''
	let pages = 0
	do {
		pages++
		if (pages > 20) fail('分页超过 20 页，请检查表数据量')
		const url = `${API}/bitable/v1/apps/${APP_TOKEN}/tables/${TABLE_ID}/records?page_size=500${pageToken ? `&page_token=${pageToken}` : ''}`
		const res = await get(url, auth.tenant_access_token)
		if (res.code !== 0) fail(`拉取记录失败: ${res.code} ${res.msg}`)
		items = items.concat(res.data.items || [])
		pageToken = res.data.page_token || ''
		if (!res.data.has_more) break
	} while (true)

	// 3. 归一化 + 校验
	const seen = new Set()
	const out = []
	const warnings = []
	for (const row of items) {
		const f = row.fields || {}
		const id = text(f.id)
		if (!id) {
			warnings.push(`跳过一行：缺少 id（${text(f['型号'])}）`)
			continue
		}
		if (seen.has(id)) fail(`id 重复: ${id}`)
		seen.add(id)

		const loose = num(f['散片价'])
		const box = num(f['盒装价'])
		const priceField = num(f['价格'])
		if (isNaN(loose) || isNaN(box) || isNaN(priceField)) fail(`价格不是数字: ${id}`)

		const status = flag(f['上架'])
		const item = { id }

		if (CATEGORY === 'cpu') {
			const pkgPrices = { 散片: loose, 盒装: box }
			const valid = Object.values(pkgPrices).filter(v => v > 0)
			item.price = valid.length ? Math.min(...valid) : (priceField > 0 ? priceField : 0)
			item.pkgPrices = pkgPrices
		} else {
			item.price = priceField > 0 ? priceField : Math.max(loose, box, 0)
		}
		item.status = status
		if (item.price <= 0 && status === 1) warnings.push(`待定价: ${id} ${text(f['型号'])}`)
		out.push(item)
	}

	if (out.length === 0) fail('解析结果为空，拒绝发布')
	if (out.length < items.length) warnings.push(`有 ${items.length - out.length} 行因缺 id 被跳过`)

	// 4. 条数骤降保护：低于上一版 80% 拒绝发布
	let prevCount = 0
	if (fs.existsSync(OUT_FILE)) {
		try {
			const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'))
			prevCount = Array.isArray(prev.items) ? prev.items.length : 0
		} catch (e) {
			prevCount = 0
		}
	}
	if (prevCount > 0 && out.length < prevCount * 0.8) {
		fail(`条数骤降保护：本次 ${out.length} 条 < 上版 ${prevCount} 条的 80%，拒绝发布`)
	}

	// 5. 输出
	const payload = {
		version: new Date().toISOString(),
		category: CATEGORY,
		count: out.length,
		items: out
	}
	fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })
	fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2), 'utf8')

	console.log(`✅ 生成完成：${out.length} 条 -> ${OUT_FILE}`)
	console.log(`   version: ${payload.version}`)
	console.log(`   有效价格: ${out.filter(i => i.price > 0).length} 条，待定价: ${out.filter(i => i.price <= 0).length} 条`)
	if (warnings.length) {
		console.log(`   警告 ${warnings.length} 条：`)
		warnings.slice(0, 5).forEach(w => console.log('   - ' + w))
	}
	if (process.env.GITHUB_OUTPUT) {
		fs.appendFileSync(process.env.GITHUB_OUTPUT, `count=${out.length}\nversion=${payload.version}\n`)
	}
}

main().catch(e => fail(e && e.stack ? e.stack : String(e)))
