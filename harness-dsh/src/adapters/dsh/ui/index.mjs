// Separate package boundary: other Harness Loader entries do not advertise a client face.
import {mountNativeHandoffs} from '../handoffs.ts'
export const name='harness-dsh-ui'
export const inject=['connection','webServer']
export function apply(ctx){mountNativeHandoffs(ctx)}
