/* eslint n/no-unsupported-features/node-builtins: "off", n/no-unpublished-import: "off" */
import assert from 'node:assert/strict'
import test from 'node:test'
import { combineRgb } from '@companion-module/base'
import Backend from '../dist/api/backend.js'
import { MiruSuiteModuleInstance } from '../dist/main.js'
import { EventHandler } from '../dist/scripts/eventhandler.js'
import { Store } from '../dist/scripts/store.js'
import {
	productionActions,
	productionFeedbackDefinitions,
	productionPresets,
	productionVariables,
	refreshProduction,
} from '../dist/production.js'
import { UpdateVariableValues } from '../dist/variables.js'

function distributorFixture() {
	const self = {
		connectionState: 'Connected',
		log() {},
		checkFeedbacks() {},
		updateStatus() {},
		updateDefinitions() {},
		setVariableValues(values) {
			this.values = values
		},
		updateVariableValues() {
			UpdateVariableValues(this)
		},
	}
	const store = new Store(self)
	self.store = store
	const devices = [
		{ id: 8, name: 'Distributor', components: { personDistributor: { distributedDeviceIds: [3] } } },
		{ id: 3, name: 'Cam 3', components: { audioAutoCut: {} } },
	]
	store.getDevices = () => devices
	store.getDeviceById = (id) => devices.find((device) => device.id === id)
	const pending = { deviceId: 3, personId: 41, personNumber: 1, personName: 'Host', kind: 'SWITCH' }
	const state = { target: 'personDistributor', deviceId: 8, pending: [pending], cameras: [] }
	store.applyLiveState(state)
	const backend = new Backend(self)
	self.backend = backend
	self.updateVariableValues()
	return { self, store, backend, state, pending }
}

test('one-press redistribution uses the displayed camera and person, and skips a changed or ambiguous proposal', async () => {
	const { self, backend, state, pending } = distributorFixture()
	const requests = []
	let fresh = state
	backend._client = {
		GET: async () => ({ data: fresh }),
		POST: async (path, params) => {
			requests.push({ path, ...params })
			return { response: { ok: true, status: 201 } }
		},
	}
	const options = { distributorId: 8, deviceId: 3, mode: 'confirm' }
	const callback = productionActions(self).decideRedistribution.callback
	assert.match(productionPresets(self)['distributor_8_camera_3-confirm'].style.text, /pending_subject/)
	assert.equal(productionVariables(self).values.distributor_8_camera_3_pending_subject, 'Host')
	await callback({ options })
	assert.deepEqual(requests, [
		{
			path: '/api/devices/{deviceId}/person-distributor/confirm',
			params: { path: { deviceId: 8 } },
			body: { cameraDeviceId: 3, personId: 41 },
		},
	])
	fresh = { ...state, pending: [{ ...pending, personId: 42, personName: 'Guest' }] }
	await callback({ options })
	assert.equal(requests.length, 1)
	assert.equal(productionVariables(self).values.distributor_8_camera_3_pending_subject, 'Guest')
	fresh = { ...state, pending: [pending, ...fresh.pending] }
	await callback({ options: { ...options, mode: 'dismiss' } })
	assert.equal(requests.length, 1)
	assert.equal(productionVariables(self).values.distributor_8_camera_3_pending_subject, 'Multiple proposals')
})

test('a redistribution press skips a new proposal until its subject is published on the button', async (t) => {
	const { self, backend, state, pending } = distributorFixture()
	const decisions = []
	const ambient = Promise.withResolvers()
	const guest = { ...state, pending: [{ ...pending, personId: 42, personName: 'Guest' }] }
	t.mock.method(globalThis, 'fetch', async (request) => {
		const path = new URL(request.url).pathname
		if (path.endsWith('/ambientMode')) return ambient.promise
		if (path.endsWith('/person-distributor/state')) return Response.json(guest)
		if (path.endsWith('/person-distributor/confirm')) {
			decisions.push(await request.json())
			return new Response(null, { status: 201, headers: { 'Content-Length': '0' } })
		}
		return new Response(null, { status: 404 })
	})
	await backend.setup('127.0.0.1', 8080)
	const refresh = refreshProduction(self).then(() => self.updateVariableValues())
	try {
		await new Promise((resolve) => setImmediate(resolve))
		assert.equal(self.values.distributor_8_camera_3_pending_subject, 'Host')
		const callback = productionActions(self).decideRedistribution.callback
		const press = { options: { distributorId: 8, deviceId: 3, mode: 'confirm' } }
		await callback(press)
		assert.deepEqual(decisions, [])
		assert.equal(self.values.distributor_8_camera_3_pending_subject, 'Guest')
		await callback(press)
		assert.deepEqual(decisions, [{ cameraDeviceId: 3, personId: 42 }])
	} finally {
		ambient.resolve(new Response(null, { status: 404 }))
		await refresh
	}
})

test('audio activity replaces the previous snapshot and cleared production state removes tallies', () => {
	const { self, store } = distributorFixture()
	const microphone = { deviceId: 3, deviceName: 'Mic', speaking: true, dominant: false, since: '2026-01-01T00:00:00Z' }
	const options = { mode: 'speaking', deviceId: 3 }
	const feedback = productionFeedbackDefinitions(self)
	store.productionSnapshots.edl = { recording: true, filename: 'show.edl' }
	store.applyLiveState({ target: 'audioActivity', microphones: [microphone], playoutChannels: [] })
	assert.equal(feedback.audioActivity.callback({ options }), true)
	assert.equal(productionVariables(self).values.device_3_speaking, true)
	store.applyLiveState({ target: 'audioActivity', microphones: [], playoutChannels: [] })
	assert.equal(feedback.audioActivity.callback({ options }), false)
	assert.equal(productionVariables(self).values.device_3_speaking, '')
	store.clearLiveState()
	assert.equal(feedback.edlRecording.callback({}), false)
	assert.equal(productionVariables(self).values.edl_filename, '')
})

test('a project update restores the playing tally without waiting for another audio event', async (t) => {
	const { self, store, backend } = distributorFixture()
	self.updateConfiguration = MiruSuiteModuleInstance.prototype.updateConfiguration
	self.eventHandler = null
	store.getDeviceById(3).components.playoutAutoCut = {}
	let projectId = 10
	const activity = {
		microphones: [],
		playoutChannels: [{ deviceId: 3, deviceName: 'Playout', playing: true, since: '2026-01-01T00:00:00Z' }],
	}
	t.mock.method(globalThis, 'fetch', async (request) => {
		const path = new URL(request.url).pathname
		if (path === '/api/devices') return Response.json(store.getDevices())
		if (path === '/api/projects/active') return Response.json({ id: projectId })
		if (path === '/api/autocut/audioActivity') return Response.json(activity)
		return Response.json([])
	})
	await backend.setup('127.0.0.1', 8080)
	await store.loadConfiguration()
	const handler = new EventHandler(self, '127.0.0.1', 8080, '', '')
	await handler.handleStateMessage(JSON.stringify({ target: 'audioActivity', ...activity }))
	assert.equal(self.values.device_3_playing, true)
	projectId = 11
	await handler.handleMessage(JSON.stringify({ type: 'PROJECT_UPDATED' }))
	assert.equal(self.values.device_3_playing, true)
	assert.equal(
		productionFeedbackDefinitions(self).audioActivity.callback({ options: { deviceId: 3, mode: 'playing' } }),
		true,
	)
})

test('a project update for the same project keeps streamed AutoCut state and clears production snapshots', async (t) => {
	const { self, store, backend } = distributorFixture()
	self.updateConfiguration = MiruSuiteModuleInstance.prototype.updateConfiguration
	self.eventHandler = null
	t.mock.method(globalThis, 'fetch', async (request) => {
		const path = new URL(request.url).pathname
		if (path === '/api/devices') return Response.json(store.getDevices())
		if (path === '/api/projects/active') return Response.json({ id: 10 })
		return Response.json([])
	})
	await backend.setup('127.0.0.1', 8080)
	await store.loadConfiguration()
	store.applyLiveState({ target: 'autoCutState', state: 'SPEAKER', scheduledTime: 8, remainingTime: 6 })
	store.productionSnapshots.edl = { recording: true, filename: 'show.edl' }
	const handler = new EventHandler(self, '127.0.0.1', 8080, '', '')
	await handler.handleMessage(JSON.stringify({ type: 'PROJECT_UPDATED' }))
	assert.equal(store.getLiveState('autoCutState')?.state, 'SPEAKER')
	assert.equal(store.productionSnapshots.edl, undefined)
})

test('a stream update takes precedence over an audio activity poll already in flight', async (t) => {
	const { self, store, backend } = distributorFixture()
	store.getDeviceById(3).components.playoutAutoCut = {}
	const poll = Promise.withResolvers()
	const channel = { deviceId: 3, deviceName: 'Playout', playing: true, since: '2026-01-01T00:00:00Z' }
	t.mock.method(globalThis, 'fetch', () => poll.promise)
	await backend.setup('127.0.0.1', 8080)
	const refresh = refreshProduction(self, 'audio')
	const handler = new EventHandler(self, '127.0.0.1', 8080, '', '')
	await handler.handleStateMessage(
		JSON.stringify({ target: 'audioActivity', microphones: [], playoutChannels: [{ ...channel, playing: false }] }),
	)
	poll.resolve(Response.json({ microphones: [], playoutChannels: [channel] }))
	await refresh
	self.updateVariableValues()
	assert.equal(self.values.device_3_playing, false)
})

test('unsupported production reads and rejected commands preserve the connection', async (t) => {
	const { self, backend } = distributorFixture()
	self.updateStatus = () => {}
	t.mock.method(
		globalThis,
		'fetch',
		async (request) => new Response(null, { status: new URL(request.url).pathname.endsWith('/confirm') ? 400 : 404 }),
	)
	await backend.setup('127.0.0.1', 8080)
	assert.equal(await backend.loadAmbientMode(), undefined)
	await assert.rejects(backend.decideRedistribution(8, 3, 41, true), /HTTP 400/)
	assert.equal(self.connectionState, 'Connected')
})

test(
	'HTTP recovery restores production controls while the GUI stream stays connected',
	{ timeout: 5000 },
	async (t) => {
		const { self, store, backend } = distributorFixture()
		self.guiStreamConnected = true
		store.configurationLoaded = true
		store.getDeviceById(3).components.presentationAutoCut = {}
		const commands = []
		let devicesUnavailable = false
		let recoveringSwitcher
		const snapshots = {
			'/api/switcher': { type: 'ATEM', connectionStatus: 'CONNECTED' },
			'/api/switcher/edl': { recording: false },
			'/api/autocut/ambientMode': { active: false, override: 'AUTO', interrupted: false },
			'/api/autocut/videoOverride/3': { available: true, override: false },
		}
		t.mock.method(globalThis, 'fetch', async (request) => {
			const url = new URL(request.url)
			if (request.method === 'POST') {
				commands.push(url.pathname)
				return new Response(null, { status: 204 })
			}
			if (url.pathname === '/api/devices') {
				return devicesUnavailable ? new Response(null, { status: 503 }) : Response.json(store.getDevices())
			}
			if (url.pathname === '/api/switcher' && recoveringSwitcher) return recoveringSwitcher.promise
			return url.pathname in snapshots ? Response.json(snapshots[url.pathname]) : new Response(null, { status: 404 })
		})
		await backend.setup('127.0.0.1', 8080)
		await store.loadLiveInputs()
		await refreshProduction(self)
		devicesUnavailable = true
		await assert.rejects(backend.loadDevices(), /503/)
		assert.equal(self.connectionState, 'Disconnected')
		devicesUnavailable = false
		const restored = Promise.withResolvers()
		self.updateStatus = () => {
			if (self.connectionState === 'Connected') restored.resolve()
		}
		recoveringSwitcher = Promise.withResolvers()
		await backend.loadDevices()
		recoveringSwitcher.resolve(Response.json(snapshots['/api/switcher']))
		await restored.promise
		assert.equal(self.connectionState, 'Connected')
		const actions = productionActions(self)
		await actions.setAmbientMode.callback({ options: { mode: 'FORCE_ON' } })
		await actions.setPresentationOverride.callback({ options: { deviceId: 3, mode: 'force' } })
		await actions.setEdlRecording.callback({ options: { mode: 'start' } })
		assert.deepEqual(commands, [
			'/api/autocut/ambientModeOverride',
			'/api/autocut/videoOverride/3',
			'/api/switcher/edl/start',
		])
	},
)

function edlFixture({ type = 'ATEM', recording = false, getFails = false, postStatus = 200 } = {}) {
	const { self, store, backend } = distributorFixture()
	const logs = []
	self.log = (level, message) => logs.push(`${level}: ${message}`)
	store.switcherState = { type, connectionStatus: 'CONNECTED', programs: [], preview: [] }
	const posts = []
	const gets = []
	const ok = { ok: true, status: 200 }
	backend._client = {
		GET: async (path) => {
			gets.push(path)
			if (getFails) return { data: undefined, response: { ok: false, status: 404 } }
			return { data: { recording, filename: recording ? 'show.edl' : undefined }, response: ok }
		},
		POST: async (path) => {
			posts.push(path)
			if (postStatus !== 200) return { data: undefined, response: { ok: false, status: postStatus } }
			recording = path.endsWith('/start')
			return { data: { recording, filename: recording ? 'show.edl' : undefined }, response: ok }
		},
	}
	return { self, store, logs, posts, gets }
}

test('Start EDL reads the recorder at press time, not a stale snapshot, and reports the result', async () => {
	const { self, store, logs, posts } = edlFixture({ recording: false })
	store.productionSnapshots.edl = { recording: true, filename: 'stale.edl' }
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'start' } })
	assert.deepEqual(posts, ['/api/switcher/edl/start'])
	assert.equal(store.productionSnapshots.edl.recording, true)
	assert.equal(store.productionSnapshots.edl.filename, 'show.edl')
	assert.ok(
		logs.some((line) => line.startsWith('info: EDL start accepted')),
		logs.join('\n'),
	)
})

test('Start EDL sends when MiruSuite reports no recorder state, and logs that it did', async () => {
	const { self, logs, posts } = edlFixture({ getFails: true })
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'start' } })
	assert.deepEqual(posts, ['/api/switcher/edl/start'])
	assert.ok(
		logs.some((line) => line.startsWith('warn: MiruSuite did not report an EDL recording state')),
		logs.join('\n'),
	)
})

test('Start EDL does nothing when the recorder is already running, and says so', async () => {
	const { self, logs, posts } = edlFixture({ recording: true })
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'start' } })
	assert.deepEqual(posts, [])
	assert.ok(
		logs.some((line) => line.includes('already reports recording on')),
		logs.join('\n'),
	)
})

test('Stop EDL works on any connected switcher, not only an ATEM', async () => {
	const { self, logs, posts } = edlFixture({ type: 'OBS', recording: true })
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'stop' } })
	assert.deepEqual(posts, ['/api/switcher/edl/stop'])
	assert.ok(
		logs.some((line) => line.startsWith('info: EDL stop accepted')),
		logs.join('\n'),
	)
})

test('EDL commands are refused, with a log line, while the switcher is disconnected', async () => {
	const { self, store, logs, posts, gets } = edlFixture({ recording: false })
	store.switcherState = { ...store.switcherState, connectionStatus: 'DISCONNECTED' }
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'start' } })
	assert.deepEqual(posts, [])
	assert.deepEqual(gets, [])
	assert.ok(
		logs.some((line) => line.startsWith('warn: EDL start ignored: the switcher is not connected')),
		logs.join('\n'),
	)
})

test('a rejected EDL command is logged as an error and does not leave the next press blocked', async () => {
	const { self, logs, posts } = edlFixture({ recording: false, postStatus: 500 })
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'start' } })
	assert.deepEqual(posts, ['/api/switcher/edl/start'])
	assert.ok(
		logs.some((line) => line.startsWith('error: EDL start failed')),
		logs.join('\n'),
	)
	await productionActions(self).setEdlRecording.callback({ options: { mode: 'start' } })
	assert.equal(posts.length, 2)
})

test('a only-pending decision confirms the single pending redistribution, and its feedback is yellow', async () => {
	const { self, backend, state, pending } = distributorFixture()
	const requests = []
	backend._client = {
		GET: async () => ({ data: state }),
		POST: async (path, params) => {
			requests.push({ path, ...params })
			return { response: { ok: true, status: 201 } }
		},
	}
	assert.equal(productionPresets(self)['distributorStatus-8'], undefined)
	assert.equal(productionFeedbackDefinitions(self).redistributionPending.defaultStyle.bgcolor, combineRgb(255, 204, 0))
	assert.equal(
		productionFeedbackDefinitions(self).redistributionPending.callback({ options: { distributorId: 8, deviceId: -1 } }),
		true,
	)
	await productionActions(self).decideRedistribution.callback({
		options: { distributorId: 8, deviceId: -1, mode: 'confirm' },
	})
	assert.deepEqual(requests, [
		{
			path: '/api/devices/{deviceId}/person-distributor/confirm',
			params: { path: { deviceId: 8 } },
			body: { cameraDeviceId: 3, personId: pending.personId },
		},
	])
})

test('a only-pending decision does nothing and explains itself when several redistributions are pending', async () => {
	const { self, store, backend, pending } = distributorFixture()
	const logs = []
	self.log = (level, message) => logs.push(`${level}: ${message}`)
	store.applyLiveState({
		target: 'personDistributor',
		deviceId: 8,
		pending: [pending, { ...pending, personId: 42 }],
		cameras: [],
	})
	self.updateVariableValues()
	const requests = []
	backend._client = {
		GET: async () => ({ data: store.getLiveState('personDistributor', 8) }),
		POST: async (path) => {
			requests.push(path)
			return { response: { ok: true, status: 201 } }
		},
	}
	await productionActions(self).decideRedistribution.callback({
		options: { distributorId: 8, deviceId: -1, mode: 'confirm' },
	})
	assert.deepEqual(requests, [])
	assert.ok(
		logs.some((line) => line.includes('2 redistributions are pending')),
		logs.join('\n'),
	)
})
