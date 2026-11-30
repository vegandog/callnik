import { createAdminClient } from '@/lib/supabase/admin'
import { VOICES } from '@/lib/constants'
import { NextRequest, NextResponse } from 'next/server'

const EL_KEY = process.env.ELEVENLABS_API_KEY!
const TELNYX_KEY = process.env.TELNYX_API_KEY!
const CALLNIK_POST_CALL_WEBHOOK_ID = '8b92c013af984f8aa75d5a78fc232eca'

// 1. No active customer without a Telnyx number
async function checkCustomersHaveNumbers() {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from('customers')
    .select('id, business_name')
    .eq('status', 'active')
    .is('telnyx_number', null)
  if (data && data.length > 0) {
    return { ok: false, message: `${data.length} active customer(s) missing telnyx_number: ${data.map(c => c.business_name).join(', ')}` }
  }
  return { ok: true, message: 'all active customers have numbers' }
}

// 2. All Telnyx active numbers registered in ElevenLabs AND supports_inbound=true
async function checkElevenLabsRegistrations() {
  const supabase = createAdminClient()
  const { data: customers } = await supabase
    .from('customers')
    .select('business_name, telnyx_number')
    .eq('status', 'active')
    .not('telnyx_number', 'is', null)

  if (!customers?.length) return { ok: true, message: 'no active numbers to check' }

  const elRes = await fetch('https://api.elevenlabs.io/v1/convai/phone-numbers', {
    headers: { 'xi-api-key': EL_KEY },
  })
  if (!elRes.ok) return { ok: false, message: 'ElevenLabs API unreachable' }
  const elData = await elRes.json()
  const elNums: { phone_number: string; supports_inbound?: boolean }[] = Array.isArray(elData) ? elData : elData.phone_numbers ?? []
  const elMap = new Map(elNums.map(n => [n.phone_number, n]))

  const missing = customers.filter(c => !elMap.has(c.telnyx_number!))
  if (missing.length > 0) {
    return { ok: false, message: `not registered in ElevenLabs: ${missing.map(c => `${c.telnyx_number} (${c.business_name})`).join(', ')}` }
  }

  // Check supports_inbound - if false, SIP trunk not configured (needs portal setup)
  const badSip = customers.filter(c => elMap.get(c.telnyx_number!)?.supports_inbound !== true)
  if (badSip.length > 0) {
    return {
      ok: false,
      message: `supports_inbound=false (SIP trunk לא מוגדר - צריך פורטל ElevenLabs): ${badSip.map(c => `${c.telnyx_number} (${c.business_name})`).join(', ')}`,
    }
  }

  return { ok: true, message: `${customers.length} number(s) registered and inbound-ready` }
}

// 3. All agents have post-call webhook connected
async function checkAgentWebhooks() {
  const bad: string[] = []
  await Promise.all(VOICES.map(async v => {
    const res = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${v.agentId}`, {
      headers: { 'xi-api-key': EL_KEY },
    })
    if (!res.ok) { bad.push(v.name); return }
    const d = await res.json()
    const webhookId = d.platform_settings?.workspace_overrides?.webhooks?.post_call_webhook_id
    if (webhookId !== CALLNIK_POST_CALL_WEBHOOK_ID) bad.push(v.name)
  }))
  if (bad.length > 0) return { ok: false, message: `missing post-call webhook: ${bad.join(', ')}` }
  return { ok: true, message: `${VOICES.length} agents have post-call webhook` }
}

// 4. Telnyx number-order notifications configured
async function checkTelnyxNotifications() {
  const res = await fetch('https://api.telnyx.com/v2/notification_settings', {
    headers: { Authorization: `Bearer ${TELNYX_KEY}` },
  })
  if (!res.ok) return { ok: false, message: 'Telnyx API error' }
  const data = await res.json()
  const settings: { status: string }[] = data.data || []
  const active = settings.filter(s => s.status === 'enabled')
  if (active.length === 0) return { ok: false, message: 'no Telnyx notification settings enabled' }
  return { ok: true, message: `${active.length} notification setting(s) enabled` }
}

// 5. Telnyx balance sufficient
async function checkTelnyxBalance() {
  const res = await fetch('https://api.telnyx.com/v2/balance', {
    headers: { Authorization: `Bearer ${TELNYX_KEY}` },
  })
  if (!res.ok) return { ok: false, message: 'Telnyx balance API error' }
  const data = await res.json()
  const balance = parseFloat(data.data?.balance || '0')
  if (balance < 10) return { ok: false, message: `low Telnyx balance: $${balance}` }
  return { ok: true, message: `Telnyx balance: $${balance}` }
}

// 6. Conversation-init responds correctly for active customer
async function checkConversationInit() {
  const supabase = createAdminClient()
  const { data: customer } = await supabase
    .from('customers')
    .select('telnyx_number, business_name')
    .eq('status', 'active')
    .not('telnyx_number', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .single()

  if (!customer) return { ok: true, message: 'no active customers to test' }

  // Send without +: ElevenLabs sends "97243763904" (no leading +)
  const number = customer.telnyx_number!.replace('+', '')
  const res = await fetch(`${process.env.NEXT_PUBLIC_BASE_URL}/api/elevenlabs/conversation-init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ called_number: number }),
  })
  if (!res.ok) return { ok: false, message: 'conversation-init endpoint error' }
  const data = await res.json()
  const bizName = data.dynamic_variables?.business_name
  if (!bizName || bizName === 'העסק') return { ok: false, message: 'conversation-init returned default business name' }

  // Clean up the test call record created
  const callId = data.dynamic_variables?.call_record_id
  if (callId) {
    await supabase.from('calls').delete().eq('id', callId)
  }

  return { ok: true, message: `conversation-init OK for ${bizName}` }
}

// 7. billing_history accessible by service_role
async function checkBillingHistory() {
  const supabase = createAdminClient()
  const { error } = await supabase.from('billing_history').select('id').limit(1)
  if (error) return { ok: false, message: `billing_history error: ${error.message}` }
  return { ok: true, message: 'billing_history accessible' }
}

// 8. Recent calls success rate
async function checkRecentCalls() {
  const supabase = createAdminClient()
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  const { data } = await supabase
    .from('calls')
    .select('id, caller_name, elevenlabs_conversation_id')
    .gte('created_at', since)
    .lt('created_at', cutoff)
    .not('elevenlabs_conversation_id', 'is', null)
  const total = data?.length ?? 0
  if (total === 0) return { ok: true, message: 'no processed calls in last 24h' }
  const succeeded = data!.filter(c => c.caller_name).length
  const rate = Math.round((succeeded / total) * 100)
  return { ok: rate >= 50 || total < 3, message: `${succeeded}/${total} calls summarized (${rate}%)` }
}

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  const auth = req.headers.get('authorization')
  // Allow public read for monitoring, but require secret for cron alerting
  const isCron = auth === `Bearer ${secret}`

  const [
    customers, elevenlabs, agentWebhooks, telnyxNotifs,
    telnyxBalance, conversationInit, billingHistory, calls,
  ] = await Promise.all([
    checkCustomersHaveNumbers(),
    checkElevenLabsRegistrations(),
    checkAgentWebhooks(),
    checkTelnyxNotifications(),
    checkTelnyxBalance(),
    checkConversationInit(),
    checkBillingHistory(),
    checkRecentCalls(),
  ])

  const checks = [
    { name: 'לקוחות - מספרי טלפון', ...customers },
    { name: 'ElevenLabs - רישום מספרים', ...elevenlabs },
    { name: 'ElevenLabs - post-call webhook', ...agentWebhooks },
    { name: 'Telnyx - notifications', ...telnyxNotifs },
    { name: 'Telnyx - יתרה', ...telnyxBalance },
    { name: 'conversation-init', ...conversationInit },
    { name: 'billing_history', ...billingHistory },
    { name: 'שיחות - אחוז הצלחה', ...calls },
  ]

  const ok = checks.every(c => c.ok)

  if (isCron && !ok) {
    const failed = checks.filter(c => !c.ok)
    const msg = `🚨 Callnik Health Alert\n${failed.map(c => `❌ ${c.name}: ${c.message}`).join('\n')}`
    try {
      const twilio = (await import('twilio')).default
      const client = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
      await client.messages.create({
        from: 'whatsapp:+14155238886',
        to: 'whatsapp:+972524680164',
        body: msg,
      })
    } catch (e) {
      console.error('Health alert failed:', e)
    }
  }

  return NextResponse.json({ ok, checks }, { status: ok ? 200 : 503 })
}
