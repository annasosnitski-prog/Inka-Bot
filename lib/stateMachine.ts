// ============================================================
// INKA-BOT — State Machine v2 contract
// Pure TypeScript. No LLM calls.
// Extractor describes the current message/project; this module owns routing.
// ============================================================

import { routeCampaign, getCampaignCardPatch } from './campaignFlow';
import { getMasterProfile } from './masters';

export type Intent =
  | 'admin_test'
  | 'idea'
  | 'price'
  | 'booking'
  | 'consultation'
  | 'existing_tattoo'
  | 'out_of_scope'
  | 'prompt_injection'
  | 'unclear';

export type LeadStatus =
  | 'new'
  | 'diagnosing'
  | 'estimated'
  | 'wants_booking'
  | 'slots_shown'
  // Client just declined every offered slot — Inka asked what specifically
  // doesn't fit (day/time) and whether there's a preference, and this
  // message is pending that answer. A distinct lead_status (not a new
  // column) so it survives a serverless restart via the existing Airtable
  // select field — see getNextStep/getCardPatchForStep 'slot_preference_clarify'.
  | 'slots_shown_clarifying'
  | 'consultation_booked'
  | 'tattoo_booked_waiting_payment'
  | 'waiting_slots'
  | 'waiting_slots_pinged'
  | 'blocked';

export type Category =
  | 'mini'
  | 'small'
  | 'medium'
  | 'medium_big'
  | 'large'
  | 'body_fit'
  | 'project'
  | null;

export type YesNo = 'yes' | 'no' | null;
export type ExistingTattoo = 'no' | 'cover' | 'modification' | 'scar_work' | null;
export type ContactChannel = 'telegram' | 'whatsapp' | null;
export type PaymentStatus = 'none' | 'waiting_prepayment' | 'waiting_confirmation' | 'paid' | null;
export type ClientType =
  | '1_undefined'
  | '2_reference'
  | '3_price_only'
  | '4_wants_meeting'
  | '5_anxious'
  | null;

// Transient message-level routing signals introduced in v2.
export type ServiceFit = 'allowed' | 'needs_clarification' | 'not_offered' | null;
export type PhotoPurpose = 'payment_proof' | 'reference' | 'other' | 'unknown' | null;

export interface ClientCard {
  telegram_id: number;
  intent: Intent;
  lead_status: LeadStatus;
  category: Category;
  idea: string | null;
  size: string | null;
  placement: string | null;
  first_tattoo: YesNo;
  existing_tattoo: ExistingTattoo;
  direct_tattoo_allowed: YesNo;
  consultation_needed: YesNo;
  active_work_time_estimate: string | null;
  price_quoted: string | null;
  price_explained: YesNo;
  price_factors: string | null;
  price_shown: YesNo;
  wants_to_book: YesNo;
  decline_followup_asked: YesNo;
  // One-time gate, same lifecycle as reference_asked/value_shown: has the
  // "what's stopping you?" question already been asked for THIS decline?
  // See ask_decline_reason.
  decline_reason_asked: YesNo;
  phone: string | null;
  client_name: string | null;
  contact_channel: ContactChannel;
  social_link: string | null;
  social_asked: YesNo;
  payment_status: PaymentStatus;
  client_type: ClientType;
  skin_notes: string | null;
  spam_count: 0 | 1 | 2 | 3;
  chosen_slot_id: string | null;
  slot_options: string[] | null;
  booked_slot_display: string | null;
  booked_slot_start_iso: string | null;
  payment_reminder_sent: YesNo;
  booked_at: string | null;
  payment_reminder_early_sent: YesNo;
  reference_asked: YesNo;
  // One-time gate, parallel to reference_asked: has the value-before-price
  // beat (pricing principle + co-design invitation + honest heads-up on the
  // free consultation/prepayment) already been given for THIS project?
  // Anna's explicit product rule (2026-11-11): the client must never get a
  // bare number — value and preparation for the master come first. Set once
  // by getCardPatchForStep('offer_value_before_price') and never reset
  // except by a genuinely new project the same way reference_asked is.
  value_shown: YesNo;
  photos_count: number;
  has_photo_this_message: boolean;
  photo_has_caption: boolean;
  force_client_mode: YesNo;
  // Persisted per-project gate: unlike the transient signals below, this is
  // a fact about the CURRENT project, carried across turns by code — not by
  // asking the Extractor to remember it from recent_history.
  service_fit: ServiceFit;
  // Guards new_project_after_booking from re-pinging the master on every
  // follow-up message about the same overflow project. A genuine SECOND
  // project now gets its own Airtable record (see pages/api/telegram.ts,
  // which resolves it before this gate ever runs) — this NextStep and flag
  // only fire for a rare THIRD concurrent project, where a real hand-off
  // (not a new record) is still the right call.
  second_project_flagged: YesNo;
  // Campaign/recruitment deep-link mode (see lib/campaigns.ts,
  // lib/campaignFlow.ts). null = normal client funnel, unchanged. Set once
  // from a recognized /start <campaign_id> payload and persisted across
  // turns + serverless restarts via Airtable (campaign_id field).
  campaign_id: string | null;
  // Generic key->value store of campaign required_info/optional_info
  // answers, keyed by the campaign's own field names. Code only reads
  // presence/absence of keys — never interprets the values.
  campaign_collected: Record<string, string> | null;
  // Set once the campaign's booking_mode handoff message has been sent —
  // routes all further messages to campaign_followup_chat instead of
  // re-running the collection loop.
  campaign_handoff_sent: YesNo;
  // Set when the client is auto-switched OUT of an active campaign back
  // into the normal funnel (see lib/campaignFlow.ts pauseCampaign) — holds
  // the campaign id so a confirmed return later in the conversation
  // (askCampaignReturn/confirmCampaignReturn) can restore campaign_collected
  // instead of starting the campaign questionnaire over. null outside of
  // this paused state.
  campaign_last_id: string | null;
  // 'yes' while Inka has just asked the client whether to actually switch
  // back to campaign_last_id (campaign_return_confirm) and is waiting for
  // an explicit answer — see pages/api/telegram.ts. null the rest of the
  // time, including once the client confirms or declines.
  campaign_return_pending: YesNo;
  // Ad-attribution label: the raw /start payload from a deep link that did
  // NOT match an active campaign (e.g. t.me/bot?start=he_coverup from a
  // Google Ads landing page button) — set once on first touch and never
  // overwritten by later messages, so the master can see which ad link a
  // client came in on. Unrelated to campaign_id/campaign_last_id, which are
  // only for the model_recruitment campaign flow (lib/campaignFlow.ts).
  lead_source: string | null;
  // Обязательное фото места при перекрытии/шраме (см. NextStep
  // ask_old_tattoo_photo/_followup) — не путать с reference_asked, который
  // про стилевой референс, а не про документирование конкретного места.
  old_photo_asked: YesNo;
  old_photo_followup_asked: YesNo;
}

export interface MessageSignals {
  is_admin_sender: boolean;
  is_prompt_injection: boolean;
  is_out_of_scope: boolean;
  is_wrong_layout: boolean;
  client_picked_slot_id: string | null;
  client_wants_other_slots: boolean;
  client_asks_for_more_slots: boolean;
  client_wants_to_reschedule: boolean;
  client_confirms_booking: YesNo;
  // v2: all are current-message signals, never persisted as project facts.
  service_fit?: ServiceFit;
  service_fit_reason?: string | null;
  // Only meaningful alongside a fresh service_fit === 'needs_clarification'
  // this same message: true when the client already named a concrete image/
  // color and the remaining ambiguity is a style/color judgment call only
  // the master can make — not missing info a text question could resolve.
  // Routes the FIRST occurrence straight past clarify_service_fit's
  // recap+question (see 'service_fit_master_judgment'). Not persisted on
  // the card — only ever read in the same request it was extracted.
  service_fit_needs_master_judgment?: boolean;
  is_new_project_request?: boolean;
  photo_purpose?: PhotoPurpose;
  // Campaign mode only: this message's answer to the currently pending
  // campaign field (see lib/campaignFlow.ts), already merged into
  // card.campaign_collected by pages/api/telegram.ts before getNextStep
  // runs. Present here only so getCampaignCardPatch has the same shape as
  // every other transient signal — the merge itself already happened.
  campaign_field_answer?: string | null;
  // Computed by code from dialog_history, not by the Extractor: how many
  // Inka replies ago the booking question (ask_wants_to_book) was last
  // asked. null = never asked in this history.
  booking_cta_replies_ago?: number | null;
  // Extractor: this message carries a question/objection/observation that
  // needs a real answer (not a bare reaction or an answer to Inka's ask).
  client_has_open_question?: boolean;
  // Extractor: client is postponing/unsure after the price (not a refusal).
  client_undecided?: boolean;
  // Extractor: двоякий отклик на вопрос про запись («ок», «давайте попробуем»).
  booking_reply_ambiguous?: boolean;
  // Extractor: client wants to talk to the master directly.
  client_wants_master_contact?: boolean;
  // Extractor (+ code regex fallback in telegram.ts): the client asks WHEN
  // they can come / which windows are free — wants to see the time before
  // leaving contacts. Lets the booking route show slots first and collect
  // phone/name after the pick (see bookingContactsOrSlots). Message-level,
  // never persisted.
  client_asks_for_slots?: boolean;
  // Extractor: the client himself asks for / agrees to a consultation or an
  // in-person meeting with the master ("консультация бесплатная? могу
  // подъехать", "давай на консультацию"), at ANY point — also before the
  // price. See isEarlyConsultation.
  client_wants_consultation?: boolean;
  // Computed by code from dialog_history: the step of Inka's previous reply.
  // Used so a post-booking question is never asked twice in a row.
  last_inka_step?: string | null;
  // Computed by code from dialog_history, like booking_cta_replies_ago: how
  // many Inka replies ago the undecided step was last used. While that is
  // more recent than the last booking question, the bot does not return to
  // asking it — the client is thinking, not waiting to be asked again.
  undecided_replies_ago?: number | null;
}

// Guard only, never a trigger: the booking question is asked when the
// conversation gives a reason (price shown, client has no open question),
// and even then not sooner than this many Inka replies after the last
// time it was asked.
export const BOOKING_CTA_MIN_GAP = 2;

export type NextStep =
  | 'admin_mode'
  | 'silence_blocked'
  | 'handle_prompt_injection'
  | 'wrong_keyboard_layout'
  | 'handle_out_of_scope_warning_1'
  | 'handle_out_of_scope_warning_2'
  | 'handle_out_of_scope_block'
  | 'handle_service_not_offered'
  | 'clarify_service_fit'
  // First time needs_clarification fires, but the Extractor judged the
  // remaining ambiguity as something only the master can decide (client
  // already named a concrete image/color — not missing info a text
  // question could resolve). Skips clarify_service_fit's recap+question:
  // recognizes the idea as a sufficient starting point and offers the
  // master/consultation directly. See signals.service_fit_needs_master_judgment.
  | 'service_fit_master_judgment'
  // The ONE clarifying question was already asked (card.service_fit was
  // already "needs_clarification" before this message) and the client's
  // new message still resolves to "needs_clarification" — they answered/
  // elaborated, the ambiguity itself didn't go away. Don't re-ask the same
  // question: acknowledge what's new and move toward the real resolution
  // (master contact / consultation), never a second identical prompt.
  | 'service_fit_unconfirmed_followup_chat'
  | 'service_gate_followup_chat'
  | 'new_project_after_booking'
  | 'clarify_booked_photo'
  | 'handle_photo_no_caption'
  | 'ask_idea'
  | 'ask_placement'
  | 'ask_size'
  | 'ask_existing_tattoo_or_skin'
  | 'ask_skin_notes_detail'
  // Перекрытие или шрам на месте будущей тату — фото места ОБЯЗАТЕЛЬНО
  // (Anna, 2026-11-20), в отличие от общего ask_reference_photo ниже,
  // который остаётся необязательным для всех остальных случаев. Твёрдая
  // просьба один раз, мягкий повтор один раз (ask_old_tattoo_photo_followup),
  // после — не блокируем дальше (см. getNextStep).
  | 'ask_old_tattoo_photo'
  | 'ask_old_tattoo_photo_followup'
  | 'ask_reference_photo'
  // Diagnosis is complete, price is not shown yet. Fires exactly ONCE per
  // project, before the first quote_price: pricing principle (how price is
  // built, not "design X = price Y"), invitation to build the design
  // together with the master, and an honest heads-up about the free
  // consultation + prepayment — and then, in the SAME message, the price
  // itself (when it is already computed), so the client is prepared for the
  // master before seeing a number, never after a bare price, and never has
  // to send another message just to hear it. See value_shown.
  | 'offer_value_before_price'
  | 'quote_price'
  | 'ask_wants_to_book'
  // Price shown, no booking decision yet, and either the client has an open
  // question/objection or the booking question was asked too recently:
  // answer the content; Responder may offer a next step only if the client
  // asks how to proceed.
  | 'price_followup_chat'
  // Client is postponing / unsure after the price (not a refusal): the
  // Commercant picks the action (explain, one gentle question, offer the
  // master, or let it rest). Never routes back to ask_wants_to_book by itself.
  | 'undecided_followup_chat'
  // Client answered the booking question vaguely ("ок", "давайте попробуем"):
  // ONE clarifying question, no booking yet.
  | 'clarify_booking_intent'
  // Client wants to talk to the master directly: the request is passed to
  // the master (existing Telegram ping), no booking is created.
  | 'master_contact_requested'
  | 'ask_phone'
  | 'ask_name'
  // Client picked a window BEFORE leaving phone/name (slots were shown
  // first). The pick is held in chosen_slot_id and lead_status stays
  // 'slots_shown'; Inka asks only for the missing contacts. As soon as
  // they arrive, the booking goes through on the held window — no second
  // slot list, no repeat of the choice.
  | 'slot_held_ask_contacts'
  | 'ask_contact_channel'
  | 'ask_social'
  | 'show_tattoo_slots'
  | 'show_consultation_slots'
  | 'slot_taken_pick_again'
  | 'unclear_slot_choice'
  | 'slot_preference_clarify'
  | 'slot_change_requested_waiting'
  | 'no_more_slots_waiting'
  | 'waiting_slots_followup_chat'
  | 'reschedule_requested_ping_master'
  | 'confirm_slot_awaiting_payment'
  | 'confirm_consultation_booked'
  | 'payment_screenshot_received'
  | 'booked_followup_chat'
  // First explicit decline, no reason given with it: ONE question about
  // what's stopping them, before accepting it as final. See decline_reason_asked.
  | 'ask_decline_reason'
  | 'all_done'
  | 'declined_followup_chat'
  // Campaign/recruitment mode (see lib/campaignFlow.ts). Generic across all
  // campaigns — which campaign and which field is being asked travels
  // alongside the card/step, never encoded in the step name itself.
  | 'campaign_intro'
  | 'campaign_ask_field'
  | 'campaign_handoff'
  | 'campaign_show_slots'
  | 'campaign_no_slots'
  | 'campaign_slots_decline_clarify'
  | 'campaign_slots_declined_waiting'
  | 'campaign_confirm_slot'
  | 'campaign_followup_chat'
  // Client is back in the normal funnel but just got asked whether to
  // actually switch to the campaign they were paused from (see
  // card.campaign_return_pending, lib/campaignFlow.ts). Persists — i.e.
  // getNextStep keeps returning it — until the client's answer resolves it
  // one way or the other.
  | 'campaign_return_confirm';

function hasSlots(card: ClientCard): boolean {
  return !!card.slot_options && card.slot_options.length > 0;
}

// Contacts the booking itself needs: phone + name always; contact channel
// only for a consultation held in chat. Never book without them.
function missingBookingContacts(card: ClientCard, isConsultation: boolean): boolean {
  if (!card.phone || !card.client_name) return true;
  return isConsultation && !card.contact_channel && getMasterProfile().consultationMode === 'chat';
}

// The window this message books: a fresh pick, or — when the client picked
// earlier, before leaving contacts (slot_held_ask_contacts) — the held one,
// as long as it is still in the list that was shown. Used by getNextStep
// and by pages/api/telegram.ts (bookSlot) so both read the same id.
export function getEffectivePickedSlotId(card: ClientCard, signals: MessageSignals): string | null {
  if (signals.client_picked_slot_id) return signals.client_picked_slot_id;
  if (signals.client_wants_other_slots || signals.client_asks_for_more_slots) return null;
  if (
    card.lead_status === 'slots_shown' &&
    card.chosen_slot_id &&
    hasSlots(card) &&
    card.slot_options!.includes(card.chosen_slot_id)
  ) {
    return card.chosen_slot_id;
  }
  return null;
}

// Booking route, contacts not complete yet. Default order is unchanged
// (phone → name → channel → slots). Only when the client himself asks
// "when can I come?" and real slots exist does the time come first — the
// contacts are then asked after the pick (slot_held_ask_contacts).
function bookingContactsOrSlots(
  card: ClientCard,
  signals: MessageSignals,
  isConsultation: boolean
): NextStep {
  const slotStep: NextStep = isConsultation ? 'show_consultation_slots' : 'show_tattoo_slots';
  if (missingBookingContacts(card, isConsultation)) {
    if (signals.client_asks_for_slots && hasSlots(card)) return slotStep;
    if (!card.phone) return 'ask_phone';
    if (!card.client_name) return 'ask_name';
    return 'ask_contact_channel';
  }
  return hasSlots(card) ? slotStep : 'no_more_slots_waiting';
}

// Anna's decision (2026-11-15): a client who himself asks for a
// consultation (or, on a consultation-route project, for the time) while
// the tattoo info is still being collected goes straight to booking the
// free consultation — the master clarifies the rest in person. No price is
// named on this path (diagnosis is not complete). Never for a confirmed
// direct (bot-booked) tattoo, and only before the price — after it the
// normal booking flow already covers this. Persisted via
// consultation_needed='yes' + wants_to_book='yes' (getCardPatchForStep), so
// the next messages (phone, name, slot pick) stay on this route.
export function isEarlyConsultation(card: ClientCard, signals: MessageSignals): boolean {
  if (card.direct_tattoo_allowed === 'yes' || card.price_shown === 'yes') return false;
  if (signals.client_wants_consultation) return true;
  if (card.consultation_needed !== 'yes') return false;
  return !!signals.client_asks_for_slots || card.wants_to_book === 'yes';
}

// Post-booking brief for a consultation booked before the diagnosis/price
// (see getNextStep isAlreadyBooked). Only consultation bookings without a
// shown price; stops as soon as value+price were given.
function getPostBookingBriefStep(card: ClientCard, signals: MessageSignals): NextStep | null {
  if (card.lead_status !== 'consultation_booked') return null;
  if (card.price_shown === 'yes' || card.value_shown === 'yes') return null;
  if (signals.client_has_open_question) return null;
  let step: NextStep;
  if (!card.idea) step = 'ask_idea';
  else if (!card.placement) step = 'ask_placement';
  else if (!card.size) step = 'ask_size';
  else step = 'offer_value_before_price';
  // Asked exactly this last time and the client didn't answer it — don't
  // repeat; the brief resumes on a later message if he comes back to it.
  if (step !== 'offer_value_before_price' && signals.last_inka_step === step) return null;
  return step;
}

// A valid pick (fresh or held): book only with full contacts, otherwise
// hold the window and ask for what is missing.
function confirmOrHold(card: ClientCard): NextStep {
  const isConsultation = card.direct_tattoo_allowed !== 'yes';
  if (missingBookingContacts(card, isConsultation)) return 'slot_held_ask_contacts';
  return isConsultation ? 'confirm_consultation_booked' : 'confirm_slot_awaiting_payment';
}

export function getNextStep(card: ClientCard, signals: MessageSignals): NextStep {
  // Hard guards first.
  if (signals.is_admin_sender && card.force_client_mode !== 'yes') return 'admin_mode';
  if (card.lead_status === 'blocked') return 'silence_blocked';
  if (signals.is_prompt_injection) return 'handle_prompt_injection';
  if (signals.is_wrong_layout) return 'wrong_keyboard_layout';

  if (signals.is_out_of_scope) {
    if (card.spam_count === 0) return 'handle_out_of_scope_warning_1';
    if (card.spam_count === 1) return 'handle_out_of_scope_warning_2';
    return 'handle_out_of_scope_block';
  }

  // Campaign/recruitment deep-link mode takes over entirely — it has its
  // own generic, config-driven routing (lib/campaignFlow.ts) and never
  // falls through into the tattoo-pricing funnel below. A null result
  // means campaign_id doesn't resolve to a known/active campaign (should
  // not normally happen once set — see pages/api/telegram.ts activation
  // guard — but a deactivated campaign mid-flight falls back safely here
  // instead of getting stuck).
  if (card.campaign_id) {
    const campaignRouting = routeCampaign(card, signals);
    if (campaignRouting) return campaignRouting.step;
  }

  // Client is in the normal funnel, but pages/api/telegram.ts just asked
  // (or is still asking) whether to switch back to campaign_last_id — keep
  // returning this step so the question never silently drops; code outside
  // getNextStep resolves campaign_return_pending from the client's answer
  // before the NEXT call to getNextStep, so this is never a real infinite
  // loop, only a persisted "still waiting" state.
  if (!card.campaign_id && card.campaign_return_pending === 'yes') {
    return 'campaign_return_confirm';
  }

  // v2 service gate: unsupported work must never reach quote/booking. The
  // persisted card.service_fit is the source of truth across turns — a
  // fresh per-message signal only overrides it when the Extractor actually
  // raised the question THIS message; otherwise the code keeps whatever was
  // already decided, instead of asking the LLM to "remember" it itself.
  //
  // Direct contact with the master works in any funnel state, booked or not,
  // and never creates a booking by itself — so it goes BEFORE the gate: a
  // client flagged "not offered"/"needs clarification" must still be able
  // to reach the master.
  //
  // Under an unresolved needs_clarification lock specifically, agreeing to
  // involve the master IS agreeing to a real consultation (that's what
  // resolves the ambiguity) — not just a one-off ping. Route to the same
  // phone/name/slots sequence the normal consultation route uses, skipping
  // the idea/size/price diagnosis (irrelevant to a question only the master
  // can answer). getCardPatchForStep sets consultation_needed='yes' to match.
  if (signals.client_wants_master_contact) {
    if (card.service_fit === 'needs_clarification') {
      return bookingContactsOrSlots(card, signals, true);
    }
    return 'master_contact_requested';
  }

  const freshServiceFit = signals.service_fit ?? null;
  const effectiveServiceFit = freshServiceFit ?? card.service_fit;
  // The refusal / clarifying question is said once, on the message that
  // raised it. Later messages under the same persisted lock ("спасибо",
  // "ок, подумаю") get a plain follow-up chat: no price, no booking, and
  // no repeat of the same refusal.
  //
  // Picking a slot is exempt: client_wants_master_contact already routed a
  // needs_clarification card into the real show_consultation_slots sequence
  // above, and that bypass never clears card.service_fit — so without this
  // guard, the client's actual slot pick on a LATER message would be
  // swallowed back into this gate (effectiveServiceFit still
  // "needs_clarification", freshServiceFit null) instead of reaching
  // slots_shown/slots_shown_clarifying below.
  if (effectiveServiceFit === 'not_offered') {
    if (freshServiceFit == null) return 'service_gate_followup_chat';
    // Stop-limit: every fresh refusal (style/size/zone) is counted in
    // spam_count (see getCardPatchForStep). After two refusals a third
    // attempt to push an unsupported request ends the dialog the same way
    // as persistent off-topic messages: final polite close, then silence,
    // and the master is notified (see buildMasterNotification).
    if (card.spam_count >= 2) return 'handle_out_of_scope_block';
    return 'handle_service_not_offered';
  }
  if (!signals.client_picked_slot_id && effectiveServiceFit === 'needs_clarification') {
    if (freshServiceFit == null) return 'service_gate_followup_chat';
    // card.service_fit here is the PRE-this-message persisted value (merge
    // never touches it, see getCardPatchForStep below) — "needs_clarification"
    // already means the one clarifying question was already asked on an
    // earlier turn. A fresh signal that still lands on needs_clarification
    // is the client's answer/elaboration, not a brand new ambiguity: don't
    // ask the same question again.
    if (card.service_fit === 'needs_clarification') return 'service_fit_unconfirmed_followup_chat';
    // First time: a concrete idea whose only open question is the master's
    // artistic call skips the clarifying question entirely (nothing left
    // for the client to answer in text).
    return signals.service_fit_needs_master_judgment
      ? 'service_fit_master_judgment'
      : 'clarify_service_fit';
  }

  // Already-booked conversations are isolated from the acquisition funnel.
  const isAlreadyBooked =
    card.lead_status === 'tattoo_booked_waiting_payment' ||
    card.lead_status === 'consultation_booked';

  if (isAlreadyBooked) {
    // By the time this card reaches getNextStep, telegram.ts has already
    // resolved a genuine SECOND project onto its own record — this branch
    // never sees that case. What lands here is the rarer THIRD concurrent
    // project, where a real hand-off (not a new record) is still correct:
    // ping the master only ONCE — without this guard, every follow-up
    // message the client sends about that project (still "different" from
    // this booked card, which never absorbs it)
    // would re-trigger the same hand-off and spam the master again.
    if (signals.is_new_project_request && card.second_project_flagged !== 'yes') {
      return 'new_project_after_booking';
    }

    if (signals.client_wants_to_reschedule) return 'reschedule_requested_ping_master';

    // Anna's decision (2026-11-15): Inka has two goals — bring the client to
    // a booking AND make the master's life easier. A consultation booked
    // before the diagnosis was complete (early consultation) still gets the
    // minimal brief AFTER the booking: what and where (+ size, needed for
    // the price), then value + price + prepayment heads-up, so the master
    // comes prepared and "почему так дорого" is taken off the table before
    // the meeting. Never twice in a row (client ignored the question → just
    // talk), and a real question from the client comes first.
    const postBookingBrief = getPostBookingBriefStep(card, signals);
    if (postBookingBrief) return postBookingBrief;

    // v2: a generic photo is NOT proof of payment. Production always supplies
    // photo_purpose explicitly (possibly null/unknown). The absent-key branch
    // exists only for older internal callers/tests predating the v2 contract.
    if (
      card.lead_status === 'tattoo_booked_waiting_payment' &&
      card.has_photo_this_message &&
      card.payment_status !== 'waiting_confirmation' &&
      card.payment_status !== 'paid'
    ) {
      const hasPhotoPurposeSignal =
        Object.prototype.hasOwnProperty.call(signals, 'photo_purpose');
      if (!hasPhotoPurposeSignal) return 'payment_screenshot_received';
      if (signals.photo_purpose === 'payment_proof') return 'payment_screenshot_received';
      if (signals.photo_purpose === 'unknown' || signals.photo_purpose == null) {
        return 'clarify_booked_photo';
      }
    }
    return 'booked_followup_chat';
  }

  const isWaitingForSlots =
    card.lead_status === 'waiting_slots' || card.lead_status === 'waiting_slots_pinged';
  if (isWaitingForSlots) {
    if (hasSlots(card)) {
      return card.direct_tattoo_allowed === 'yes' ? 'show_tattoo_slots' : 'show_consultation_slots';
    }
    if (signals.client_wants_other_slots || signals.client_asks_for_more_slots) {
      return 'no_more_slots_waiting';
    }
    return 'waiting_slots_followup_chat';
  }

  // A photo with no caption needs one small clarification before diagnosis —
  // but only if the Extractor couldn't already read idea/placement off the
  // photo itself (a reference mockup shown on a visible body part needs no
  // "what matters in the photo" question; an isolated sketch still does).
  if (
    card.has_photo_this_message &&
    !card.photo_has_caption &&
    (!card.idea || !card.placement)
  ) {
    return 'handle_photo_no_caption';
  }

  // Client just declined every offered slot and was asked what specifically
  // doesn't fit (day/time) and whether there's a preference — THIS message
  // is that answer, whatever it says. Treated as free text, not re-checked
  // against client_wants_other_slots (that Extractor signal is tuned to
  // detect a decline, not to recognize a reply to our own follow-up
  // question). client_picked_slot_id is only recognized by the Extractor
  // when lead_status = "slots_shown" exactly (see extractorPrompt.txt), so
  // it won't normally fire here even if the client names a number instead
  // of a preference — this branch just keeps that path safe if it ever does.
  if (card.lead_status === 'slots_shown_clarifying') {
    if (signals.client_picked_slot_id) {
      const isValidChoice = hasSlots(card) && card.slot_options!.includes(signals.client_picked_slot_id);
      if (!isValidChoice) return 'slot_taken_pick_again';
      return confirmOrHold(card);
    }
    return 'slot_change_requested_waiting';
  }

  // Slots already shown: interpret the client's choice before anything else.
  if (card.lead_status === 'slots_shown') {
    // A fresh pick, or the window already held while contacts are collected.
    const pickedSlotId = getEffectivePickedSlotId(card, signals);
    if (pickedSlotId) {
      const isValidChoice = hasSlots(card) && card.slot_options!.includes(pickedSlotId);
      if (!isValidChoice) return 'slot_taken_pick_again';
      return confirmOrHold(card);
    }
    // Before treating the decline as a dead-end, ask what specifically
    // doesn't fit and whether there's a preferred day/time — the answer
    // comes back on the next turn via slots_shown_clarifying above.
    if (signals.client_wants_other_slots) return 'slot_preference_clarify';
    if (signals.client_asks_for_more_slots) {
      if (hasSlots(card)) {
        return card.direct_tattoo_allowed === 'yes'
          ? 'show_tattoo_slots'
          : 'show_consultation_slots';
      }
      return 'no_more_slots_waiting';
    }
    // Уже переспросили номер на прошлом ходу, а клиент снова не выбрал —
    // значит, он не выбирает из списка (пишет другие дни/время, "ни один не
    // подходит"). Не просим номер по кругу, а спрашиваем, что подошло бы.
    if (signals.last_inka_step === 'unclear_slot_choice') return 'slot_preference_clarify';
    return 'unclear_slot_choice';
  }

  // Client asked for the consultation before the diagnosis is complete —
  // book it now instead of continuing the questionnaire.
  if (isEarlyConsultation(card, signals)) return bookingContactsOrSlots(card, signals, true);

  // Diagnosis / pricing inputs.
  if (!card.idea) return 'ask_idea';
  if (!card.placement) return 'ask_placement';
  if (!card.size) return 'ask_size';
  if (!card.existing_tattoo) return 'ask_existing_tattoo_or_skin';

  const needsSkinDetail =
    (card.existing_tattoo === 'cover' ||
      card.existing_tattoo === 'modification' ||
      card.existing_tattoo === 'scar_work') &&
    !card.skin_notes;
  if (needsSkinDetail) return 'ask_skin_notes_detail';

  // Перекрытие/шрам — фото места ОБЯЗАТЕЛЬНО, не как общий необязательный
  // референс ниже. Твёрдая просьба, один мягкий повтор, затем не блокируем
  // дальше — мастер увидит отсутствие фото сам в карточке/диалоге.
  // card.photos_count — сохранённое состояние ДО этого сообщения (счётчик
  // в Airtable увеличивается уже после выбора NextStep, см. pages/api/
  // telegram.ts). has_photo_this_message добавлен отдельно: без него
  // первый же ответ клиента с фото (после старта "мягкого повтора" —
  // old_photo_asked уже 'yes') всё равно уходил в ask_old_tattoo_photo_
  // followup, а тот шаг (в отличие от ask_old_tattoo_photo и ask_reference_
  // photo) не умеет сказать "фото уже есть — иди дальше" и переспрашивал
  // в лоб то, что клиент только что прислал (баг, живой пример 2026-11-22).
  const needsOldPhotoProof =
    (card.existing_tattoo === 'cover' || card.existing_tattoo === 'scar_work') &&
    card.photos_count === 0 &&
    !card.has_photo_this_message;
  if (needsOldPhotoProof) {
    if (card.old_photo_asked !== 'yes') return 'ask_old_tattoo_photo';
    if (card.old_photo_followup_asked !== 'yes') return 'ask_old_tattoo_photo_followup';
  }

  // Migration compatibility: old cards may have reference_asked=null even
  // though photos_count>0 already proves a reference/photo existed. Treat that
  // legacy null state as satisfied. A real NEW PROJECT sets reference_asked='no'
  // explicitly, so photos from an old project cannot suppress the new ask.
  const hasLegacyReference =
    card.reference_asked === null && card.photos_count > 0;
  if (card.reference_asked !== 'yes' && !hasLegacyReference) {
    return 'ask_reference_photo';
  }

  // Price must be shown, not merely calculated internally.
  // Value before price, always, once per project — see value_shown.
  if (card.value_shown !== 'yes') return 'offer_value_before_price';

  const hasPrice = !!card.price_quoted || card.price_explained === 'yes';
  if (!hasPrice || card.price_shown !== 'yes') return 'quote_price';

  const effectiveWantsToBook =
    card.wants_to_book === 'yes'
      ? 'yes'
      : signals.client_confirms_booking ?? card.wants_to_book;

  if (effectiveWantsToBook === null) {
    // Content first: a question or objection gets an answer, not a CTA.
    if (signals.client_has_open_question) return 'price_followup_chat';
    // Thinking is not a refusal and not a reason to ask again.
    if (signals.client_undecided) return 'undecided_followup_chat';
    if (signals.booking_reply_ambiguous) return 'clarify_booking_intent';
    const ago = signals.booking_cta_replies_ago;
    const undecidedAgo = signals.undecided_replies_ago;
    if (undecidedAgo != null && (ago == null || undecidedAgo < ago)) return 'undecided_followup_chat';
    if (ago != null && ago < BOOKING_CTA_MIN_GAP) return 'price_followup_chat';
    return 'ask_wants_to_book';
  }
  if (effectiveWantsToBook === 'no') {
    // Anna's explicit reversal (2026-11-11): a bare decline ("нет, спасибо")
    // gets ONE question about what's stopping them, before accepting it —
    // so the bot can try to address a real objection on the spot, or at
    // least pass a concrete reason to the master. Only when the decline
    // already came WITH a reason (client_has_open_question this message)
    // do we skip straight to all_done, which already answers that reason —
    // asking again would just repeat a question the client already answered.
    if (card.decline_reason_asked !== 'yes' && !signals.client_has_open_question) {
      return 'ask_decline_reason';
    }
    return card.decline_followup_asked === 'yes' ? 'declined_followup_chat' : 'all_done';
  }

  // Direct tattoo route.
  if (card.direct_tattoo_allowed === 'yes') {
    if (!card.price_quoted) return 'quote_price';
    // «Первая ли тату» — необязательный вопрос про клиента, он спрашивается
    // раньше, вместе со сбором информации (ask_existing_tattoo_or_skin), и
    // запись не блокирует.
    // Соцсеть спрашиваем уже после записи (см. confirm_*), не перед слотами.
    return bookingContactsOrSlots(card, signals, false);
  }

  // Consultation route.
  if (card.consultation_needed === 'yes') {
    // Очная консультация: клиент придёт сам, связь остаётся в телеграме —
    // канал не спрашиваем. Канал нужен, только когда консультация в переписке
    // (см. missingBookingContacts).
    return bookingContactsOrSlots(card, signals, true);
  }

  return 'quote_price';
}

export interface CardPatch {
  lead_status?: LeadStatus;
  spam_count?: 0 | 1 | 2 | 3;
  chosen_slot_id?: string | null;
  wants_to_book?: YesNo;
  slot_options?: string[] | null;
  payment_status?: PaymentStatus;
  social_asked?: YesNo;
  price_shown?: YesNo;
  decline_followup_asked?: YesNo;
  decline_reason_asked?: YesNo;
  reference_asked?: YesNo;
  old_photo_asked?: YesNo;
  old_photo_followup_asked?: YesNo;
  value_shown?: YesNo;
  service_fit?: ServiceFit;
  consultation_needed?: YesNo;
  second_project_flagged?: YesNo;
  campaign_collected?: Record<string, string> | null;
  campaign_handoff_sent?: YesNo;
}

export function getCardPatchForStep(
  step: NextStep,
  card: ClientCard,
  signals: MessageSignals
): CardPatch {
  // Campaign cards get a fully separate patch function — the tattoo-funnel
  // preamble below (wants_to_book / reference_asked bookkeeping) doesn't
  // apply and shouldn't touch a campaign card's fields.
  if (card.campaign_id) {
    return getCampaignCardPatch(step, card, signals);
  }

  const patch: CardPatch = {};

  if (signals.client_confirms_booking !== null && card.wants_to_book !== 'yes') {
    patch.wants_to_book = signals.client_confirms_booking;
  }

  // Persist service_fit only when the Extractor actually raised it this
  // message (including "allowed", which is how a prior lock gets cleared).
  // A null signal means the question didn't come up now — leave the card's
  // existing value untouched rather than overwriting it with null.
  if (signals.service_fit != null) {
    patch.service_fit = signals.service_fit;
  }

  // Agreeing to involve the master under an unresolved needs_clarification
  // lock IS agreeing to a real consultation (see getNextStep) — mark the
  // route so telegram.ts's calendar lookup actually fires for it, same as
  // any other consultation_needed='yes' card.
  if (card.service_fit === 'needs_clarification' && signals.client_wants_master_contact) {
    patch.consultation_needed = 'yes';
  }

  // Early consultation (see isEarlyConsultation): persist the route so the
  // following messages stay on it and telegram.ts fetches consultation slots.
  if (
    !card.campaign_id &&
    card.lead_status !== 'tattoo_booked_waiting_payment' &&
    card.lead_status !== 'consultation_booked' &&
    isEarlyConsultation(card, signals)
  ) {
    patch.consultation_needed = 'yes';
    patch.wants_to_book = 'yes';
  }

  // A real project/reference photo satisfies the per-project reference ask.
  // For no-caption photos, handle_photo_no_caption itself is the reference
  // clarification, so do not ask for another reference on the next turn.
  if (
    card.has_photo_this_message &&
    card.lead_status !== 'tattoo_booked_waiting_payment' &&
    card.lead_status !== 'consultation_booked'
  ) {
    patch.reference_asked = 'yes';
  }

  switch (step) {
    case 'ask_decline_reason':
      return { ...patch, decline_reason_asked: 'yes' };
    case 'all_done':
      return { ...patch, decline_followup_asked: 'yes' };
    case 'handle_out_of_scope_warning_1':
      return { ...patch, spam_count: 1 };
    case 'handle_out_of_scope_warning_2':
      return { ...patch, spam_count: 2 };
    case 'handle_out_of_scope_block':
      return { ...patch, spam_count: 3, lead_status: 'blocked' };
    case 'handle_service_not_offered': {
      const next = Math.min((card.spam_count ?? 0) + 1, 2);
      return { ...patch, spam_count: next as 0 | 1 | 2 };
    }
    case 'reschedule_requested_ping_master':
      return { ...patch, lead_status: 'waiting_slots_pinged' };
    case 'slot_preference_clarify':
      return { ...patch, chosen_slot_id: null, lead_status: 'slots_shown_clarifying' };
    // Hold the picked window; lead_status stays 'slots_shown' so the next
    // message with the contacts books exactly this window.
    case 'slot_held_ask_contacts':
      return { ...patch, chosen_slot_id: getEffectivePickedSlotId(card, signals) };
    case 'slot_change_requested_waiting':
    case 'no_more_slots_waiting':
      return { ...patch, chosen_slot_id: null, lead_status: 'waiting_slots' };
    case 'new_project_after_booking':
      return { ...patch, second_project_flagged: 'yes' };
    case 'ask_social':
      return { ...patch, social_asked: 'yes' };
    case 'ask_reference_photo':
      return { ...patch, reference_asked: 'yes' };
    case 'ask_old_tattoo_photo':
      return { ...patch, old_photo_asked: 'yes' };
    case 'ask_old_tattoo_photo_followup':
      return { ...patch, old_photo_followup_asked: 'yes' };
    // Ценность и цена теперь одним сообщением: если цена уже посчитана, она
    // названа в этой же реплике, поэтому quote_price её не повторяет.
    case 'offer_value_before_price':
      return card.price_quoted || card.price_explained === 'yes'
        ? { ...patch, value_shown: 'yes', price_shown: 'yes' }
        : { ...patch, value_shown: 'yes' };
    case 'quote_price':
      return { ...patch, price_shown: 'yes' };
    // The first master-judgment reply never names a price (responder.txt:
    // blackwork principle + what's unclear comes first, see Anna
    // 2026-11-02). Only once the client keeps the conversation going
    // (service_fit_unconfirmed_followup_chat) is a price volunteered, if
    // one was already computable — mark it shown so quote_price doesn't
    // repeat the same number once service_fit later resolves to "allowed".
    case 'service_fit_unconfirmed_followup_chat':
      return card.price_quoted ? { ...patch, price_shown: 'yes' } : patch;
    // A fresh list drops any earlier hold — the client picks again from it.
    case 'show_tattoo_slots':
    case 'show_consultation_slots':
      return { ...patch, chosen_slot_id: null, lead_status: 'slots_shown' };
    case 'confirm_slot_awaiting_payment':
      return {
        ...patch,
        lead_status: 'tattoo_booked_waiting_payment',
        slot_options: null,
        payment_status: 'waiting_prepayment',
        social_asked: 'yes',
      };
    case 'confirm_consultation_booked':
      return { ...patch, lead_status: 'consultation_booked', slot_options: null, social_asked: 'yes' };
    case 'payment_screenshot_received':
      return { ...patch, payment_status: 'waiting_confirmation' };
    default:
      return patch;
  }
}
