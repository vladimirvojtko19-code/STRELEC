'use strict';

const { initializeApp } = require('firebase-admin/app');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');
const { defineSecret, defineString } = require('firebase-functions/params');
const { HttpsError, onCall, onRequest } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const Stripe = require('stripe');

initializeApp();
setGlobalOptions({ region: 'europe-west1' });

const stripeSecretKey = defineSecret('STRIPE_SECRET_KEY');
const stripeWebhookSecret = defineSecret('STRIPE_WEBHOOK_SECRET');
const appBaseUrl = defineString('APP_BASE_URL');

const PLANS = Object.freeze({
  pro: Object.freeze({
    priceId: 'price_1Uiv9rP0rBKSMj8GfUwLMFyv',
    amount: 199
  }),
  vip: Object.freeze({
    priceId: 'price_1UivAZP0rBKSMj8GYaWNmZAA',
    amount: 399
  })
});
const PLAN_BY_PRICE_ID = new Map(
  Object.entries(PLANS).map(([tier, plan]) => [plan.priceId, tier])
);
const REWARD_PLAYER_IDS = new Set(['p30', 'p31', 'p22', 'p21', 'p28', 'p16', 'p84']);
const db = getFirestore();

function getStripe() {
  return new Stripe(stripeSecretKey.value());
}

function getAppUrl() {
  let url;
  try {
    url = new URL(appBaseUrl.value());
  } catch {
    throw new HttpsError('failed-precondition', 'Aplikácia nemá nastavenú platnú verejnú URL.');
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
    throw new HttpsError('failed-precondition', 'URL aplikácie musí používať HTTPS.');
  }
  return url;
}

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Pred pokračovaním sa prihlás do svojho účtu.');
  }
  return request.auth.uid;
}

function getCustomerRef(uid) {
  return db.collection('stripeCustomers').doc(uid);
}

function getBillingRef(uid) {
  return db.collection('users').doc(uid).collection('billing').doc('current');
}

function getRewardRef(uid) {
  return db.collection('users').doc(uid).collection('billing').doc('firstPaymentReward');
}

async function getOrCreateCustomer(stripe, uid, email) {
  const ref = getCustomerRef(uid);
  const existing = await ref.get();
  if (existing.exists && existing.get('customerId')) {
    return existing.get('customerId');
  }

  const customer = await stripe.customers.create({
    ...(email ? { email } : {}),
    metadata: { firebaseUID: uid }
  });
  await ref.set({ customerId: customer.id, updatedAt: FieldValue.serverTimestamp() });
  return customer.id;
}

async function resolveUid(customerId, metadata = {}) {
  if (metadata.firebaseUID && typeof metadata.firebaseUID === 'string') {
    return metadata.firebaseUID;
  }
  if (!customerId) return null;
  const matches = await db.collection('stripeCustomers')
    .where('customerId', '==', customerId)
    .limit(1)
    .get();
  return matches.empty ? null : matches.docs[0].id;
}

function subscriptionDetails(subscription) {
  const priceId = subscription.items?.data?.[0]?.price?.id || '';
  const tier = PLAN_BY_PRICE_ID.get(priceId) || 'free';
  const entitled = (subscription.status === 'active' || subscription.status === 'trialing') && tier !== 'free';
  return {
    tier: entitled ? tier : 'free',
    status: subscription.status,
    subscriptionId: subscription.id,
    priceId,
    currentPeriodEnd: subscription.current_period_end || null,
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end)
  };
}

async function saveSubscription(uid, subscription) {
  const customerId = typeof subscription.customer === 'string'
    ? subscription.customer
    : subscription.customer?.id;
  if (customerId) {
    await getCustomerRef(uid).set({
      customerId,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  }
  await getBillingRef(uid).set({
    ...subscriptionDetails(subscription),
    updatedAt: FieldValue.serverTimestamp()
  });
}

async function grantFirstPaymentReward(uid, subscriptionId) {
  const ref = getRewardRef(uid);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (snapshot.exists) return;
    transaction.set(ref, {
      status: 'pending',
      subscriptionId,
      createdAt: FieldValue.serverTimestamp()
    });
  });
}

async function processPaidSubscriptionCheckout(stripe, session, uid) {
  if (session.mode !== 'subscription' || session.payment_status !== 'paid' || !session.subscription) {
    return;
  }
  const subscriptionId = typeof session.subscription === 'string'
    ? session.subscription
    : session.subscription.id;
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  await saveSubscription(uid, subscription);
  await grantFirstPaymentReward(uid, subscription.id);
}

exports.createSubscriptionCheckout = onCall(
  { secrets: [stripeSecretKey] },
  async (request) => {
    const uid = requireUser(request);
    const tier = request.data?.tier;
    const plan = PLANS[tier];
    if (!plan) throw new HttpsError('invalid-argument', 'Vyber platný plán PRO alebo VIP.');

    const stripe = getStripe();
    const customerId = await getOrCreateCustomer(stripe, uid, request.auth.token.email);
    const existingSubscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 20
    });
    const hasCurrentSubscription = existingSubscriptions.data.some((subscription) =>
      ['active', 'trialing', 'past_due', 'unpaid'].includes(subscription.status)
    );
    if (hasCurrentSubscription) {
      throw new HttpsError('failed-precondition', 'Už máš predplatné. Otvor správu predplatného na zmenu plánu.');
    }

    const price = await stripe.prices.retrieve(plan.priceId);
    if (
      !price.active ||
      price.type !== 'recurring' ||
      price.currency !== 'eur' ||
      price.unit_amount !== plan.amount ||
      price.recurring?.interval !== 'month'
    ) {
      throw new HttpsError(
        'failed-precondition',
        'Cena v Stripe sa nezhoduje s očakávaným mesačným plánom. Platba nebola spustená.'
      );
    }

    const baseUrl = getAppUrl();
    const successUrl = new URL(baseUrl);
    successUrl.searchParams.set('checkout', 'success');
    successUrl.searchParams.set('session_id', '{CHECKOUT_SESSION_ID}');
    const cancelUrl = new URL(baseUrl);
    cancelUrl.searchParams.set('checkout', 'cancel');

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      client_reference_id: uid,
      line_items: [{ price: plan.priceId, quantity: 1 }],
      success_url: successUrl.toString(),
      cancel_url: cancelUrl.toString(),
      metadata: { firebaseUID: uid, tier },
      subscription_data: { metadata: { firebaseUID: uid, tier } },
      allow_promotion_codes: false
    });
    if (!session.url) {
      throw new HttpsError('internal', 'Stripe nevrátil bezpečný odkaz na platbu.');
    }
    return { url: session.url };
  }
);

exports.createBillingPortalSession = onCall(
  { secrets: [stripeSecretKey] },
  async (request) => {
    const uid = requireUser(request);
    const customerSnapshot = await getCustomerRef(uid).get();
    const customerId = customerSnapshot.get('customerId');
    if (!customerId) {
      throw new HttpsError('failed-precondition', 'Pre tento účet sa nenašlo aktívne Stripe predplatné.');
    }
    const portal = await getStripe().billingPortal.sessions.create({
      customer: customerId,
      return_url: getAppUrl().toString()
    });
    return { url: portal.url };
  }
);

exports.getSubscriptionStatus = onCall(
  { secrets: [stripeSecretKey] },
  async (request) => {
    const uid = requireUser(request);
    const stripe = getStripe();
    const checkoutSessionId = request.data?.checkoutSessionId;

    if (checkoutSessionId) {
      if (typeof checkoutSessionId !== 'string' || !checkoutSessionId.startsWith('cs_')) {
        throw new HttpsError('invalid-argument', 'Neplatný identifikátor Checkout relácie.');
      }
      const session = await stripe.checkout.sessions.retrieve(checkoutSessionId);
      if (session.client_reference_id !== uid && session.metadata?.firebaseUID !== uid) {
        throw new HttpsError('permission-denied', 'Táto platobná relácia nepatrí prihlásenému účtu.');
      }
      await processPaidSubscriptionCheckout(stripe, session, uid);
    }

    const customerSnapshot = await getCustomerRef(uid).get();
    const customerId = customerSnapshot.get('customerId');
    let activeSubscription = null;
    if (customerId) {
      const subscriptions = await stripe.subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 20
      });
      activeSubscription = subscriptions.data.find((subscription) =>
        ['active', 'trialing'].includes(subscription.status) &&
        PLAN_BY_PRICE_ID.has(subscription.items?.data?.[0]?.price?.id)
      ) || null;
    }

    const entitlement = activeSubscription
      ? subscriptionDetails(activeSubscription)
      : { tier: 'free', status: 'inactive', currentPeriodEnd: null, cancelAtPeriodEnd: false };
    if (activeSubscription) await saveSubscription(uid, activeSubscription);
    else await getBillingRef(uid).set({
      ...entitlement,
      updatedAt: FieldValue.serverTimestamp()
    });

    const rewardSnapshot = await getRewardRef(uid).get();
    return {
      ...entitlement,
      rewardPending: rewardSnapshot.exists && rewardSnapshot.get('status') === 'pending',
      rewardPlayerId: rewardSnapshot.get('status') === 'claimed'
        ? rewardSnapshot.get('playerId')
        : null
    };
  }
);

exports.claimFirstPaymentReward = onCall(
  async (request) => {
    const uid = requireUser(request);
    const playerId = request.data?.playerId;
    if (!REWARD_PLAYER_IDS.has(playerId)) {
      throw new HttpsError('invalid-argument', 'Vybraná bonusová karta nie je povolená.');
    }
    const ref = getRewardRef(uid);
    return db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) {
        throw new HttpsError('failed-precondition', 'Bonusový hráč ešte nie je dostupný pre tento účet.');
      }
      const existing = snapshot.get('playerId');
      if (snapshot.get('status') === 'claimed' && existing) {
        return { playerId: existing };
      }
      if (snapshot.get('status') !== 'pending') {
        throw new HttpsError('failed-precondition', 'Bonusového hráča už nie je možné vyzdvihnúť.');
      }
      transaction.update(ref, {
        status: 'claimed',
        playerId,
        claimedAt: FieldValue.serverTimestamp()
      });
      return { playerId };
    });
  }
);

exports.stripeWebhook = onRequest(
  { secrets: [stripeSecretKey, stripeWebhookSecret] },
  async (request, response) => {
    if (request.method !== 'POST') {
      response.set('Allow', 'POST').status(405).send('Method not allowed');
      return;
    }
    let event;
    try {
      event = getStripe().webhooks.constructEvent(
        request.rawBody,
        request.headers['stripe-signature'],
        stripeWebhookSecret.value()
      );
    } catch (error) {
      console.warn('Stripe webhook signature verification failed.', error.message);
      response.status(400).send('Invalid Stripe signature');
      return;
    }

    try {
      const stripe = getStripe();
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const uid = session.client_reference_id || session.metadata?.firebaseUID;
        if (uid && session.customer) {
          await getCustomerRef(uid).set({
            customerId: typeof session.customer === 'string' ? session.customer : session.customer.id,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
          await processPaidSubscriptionCheckout(stripe, session, uid);
        }
      } else if (event.type.startsWith('customer.subscription.')) {
        const subscription = event.data.object;
        const customerId = typeof subscription.customer === 'string'
          ? subscription.customer
          : subscription.customer?.id;
        const uid = await resolveUid(customerId, subscription.metadata || {});
        if (uid) await saveSubscription(uid, subscription);
      } else if (event.type === 'invoice.paid') {
        const invoice = event.data.object;
        if (invoice.billing_reason === 'subscription_create' && invoice.amount_paid > 0 && invoice.subscription) {
          const subscriptionId = typeof invoice.subscription === 'string'
            ? invoice.subscription
            : invoice.subscription.id;
          const subscription = await stripe.subscriptions.retrieve(subscriptionId);
          const customerId = typeof subscription.customer === 'string'
            ? subscription.customer
            : subscription.customer?.id;
          const uid = await resolveUid(customerId, subscription.metadata || {});
          if (uid) {
            await saveSubscription(uid, subscription);
            await grantFirstPaymentReward(uid, subscription.id);
          }
        }
      }
      response.status(200).json({ received: true });
    } catch (error) {
      console.error(`Stripe webhook processing failed for ${event.id}.`, error);
      response.status(500).send('Webhook processing failed');
    }
  }
);
