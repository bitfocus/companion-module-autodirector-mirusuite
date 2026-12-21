/* eslint n/no-unsupported-features/node-builtins: "off", n/no-unpublished-import: "off" */
import assert from 'node:assert/strict'
import test from 'node:test'
import Backend from '../dist/api/backend.js'
import { Store } from '../dist/scripts/store.js'
import {
	productionActions,
	productionFeedbackDefinitions,
	productionPresets,
	productionVariables,
} from '../dist/production.js'

function distributorFixture() {
	const self = { connectionState: 'Connected', log() {}, checkFeedbacks() {}, updateVariableValues() {} }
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
