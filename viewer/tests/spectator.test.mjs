import test from 'node:test'
import assert from 'node:assert/strict'
import {normState} from '../src/data/normalize.ts'
import {resolveDataMode} from '../src/data/config.ts'

test('spectator state carries a paused snapshot and only elapsed play time', () => {
  const run = normState({run:{id:'test', round:84, activeMs:5200, label:'West', status:'paused', pauseReason:'Between sessions'}}).run
  assert.deepEqual([run.round,run.activeMs,run.label,run.status,run.pauseReason], [84,5200,'West','paused','Between sessions'])
  assert.equal(normState({run:{activeMs: 'a string'}}).run.activeMs,undefined)
})

test('a stream URL can still target the original service or a fixture', () => {
  assert.deepEqual(resolveDataMode('?api=https://elsewhere.example','https://stream.example'), {kind:'http',base:'https://elsewhere.example'})
  assert.deepEqual(resolveDataMode('?fixture=live1','https://stream.example'), {kind:'fixture',name:'live1'})
})
