import { DAY, effectiveStatus, instanceExpiry } from './expiry';
import { assertBudgetAllowsSpend } from '../account/budget.service';
import { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { readUsageAttribution } from './usage-attribution';
import { exitObservationEnabled, formatExitObservation, type ExitState } from './exit-observation';
import { prisma } from '../../app';
import { mapBackendError } from '../../gateway/error-mapper';
import { PUBLIC_DYNAMIC_2_PRODUCT_NO, toPublicDynamicProductNo } from '../../gateway/dynamic-product';
import { getCatalogEntry } from '../support/error-catalog';
import { recordProvisioningOutcome, provisioningFailure } from '../support/customer-activity';
import { recordFirstRealTraffic } from '../analytics/conversion-attribution.service';
import { AppError } from '../../utils/response';
import {
  ERROR_CODES,
  SESSION_STATUS,
  SESSION_TYPE,
} from '../../config/constants';
import { generateSessionId } from '../../utils/id-generator';
import { encrypt, decrypt } from '../../utils/crypto';
import * as backend from '../../gateway/backend-client';
import {
  CreateSessionRequest,
  ListSessionsQuery,
} from './session.schema';
import { shouldReleaseStaticResource } from './session-lifecycle';
import { retireExpiredGrant, managedGrant, readManagedBalance } from '../account/trial-credit';
import { confirmedPayment, trialCreditExpired, creditMetadata } from '../account/trial-policy';
import { createBudgetedSession } from '../account/budget.service';
import { refundableCharge } from '../../utils/billing';
import {
  getOpenAgentPriceMap,
  getOpenAgentDynamicPrice,
  resolveOpenAgentPrice,
  isDynamicProfitMode,
  isStaticProfitMode,
  getDynamicProfitUsd,
  getStaticProfitUsd,
  usdWithProfit,
  profitUsdToCny,
} from '../product/agent-pricing';
import { matchesPublicOrUpstream } from '../product/public-product-no';
import {
  assertPriceMatches,
  assertProjectSelection,
  assertProtocolSupported,
  projectIds,
  assertStaticOrderTerms,
  staticOrderPriceFactor,
  transactionDebitCny,
} from './session-policy';
import { probeProxyEndpoint } from './proxy-probe';
import { scheduleUpstreamCleanup } from './upstream-cleanup.service';
import { OPS_ALERT_EVENTS, sendOpsAlert } from '../ops/ops-alert.service';
import { CONSOLE_BILLING_URL, INSUFFICIENT_BALANCE_MESSAGE, supportContactLine } from '../support/support-contact';
import { redactString } from '../support/redact';

const STATIC_ORDER_READY_TIMEOUT_MS = 120_000;
const STATIC_ORDER_POLL_MS = 3_000;

type ProductInfo = {
  backendProductNo: string;
  price: number;
  proxyType: number;
  flow: number;
  stock?: number;
  country?: string;
  city?: string;
  duration: number;
  unit: number;
  projectId?: string;
  projectRequired?: boolean;
  validProjectIds?: string[];
  upstreamPrice?: number;
};

function staticTermDays(product: ProductInfo): number {
  if (product.unit === 3) return product.duration >= 12 ? 365 : product.duration * 30;
  return product.duration;
}

export async function createSession(
  agentId: number,
  input: CreateSessionRequest,
  idempotencyKey?: string
) {
  if (input.continuity === 'strict' && !exitObservationEnabled()) {
    throw new AppError(ERROR_CODES.EXIT_IP_UNVERIFIED, 'Exit observation is disabled');
  }

  if (input.auto_renew && (input.session_type !== 'static' || input.provisioning_mode === 'existing' || input.quantity !== 1))
    throw new AppError(ERROR_CODES.INVALID_REQUEST,'Auto-renew requires one purchased static IP.');
  assertProtocolSupported(input.session_type, input.protocol);
  const agent = await prisma.agentApp.findUnique({
    where: { id: agentId },
    include: { wallet: { select: { trialExpiresAt: true } } },
  });
  if (!agent) {
    throw new AppError(
      ERROR_CODES.AUTH_INVALID_KEY,
      'Agent not found'
    );
  }

  if (
    !agent.backendUserId ||
    !agent.backendUsername ||
    !agent.backendPasswordEnc
  ) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Backend account is not ready. Complete backend sync before creating sessions.',
      { backend_ready: false }
    );
  }

  const activeSessions = await prisma.agentSession.count({
    where: {
      agentId,
      OR:[{expiresAt:null},{expiresAt:{gt:new Date()}}],
      status: {
        in: [SESSION_STATUS.ACTIVE, SESSION_STATUS.CREATING],
      },
    },
  });

  if (activeSessions >= agent.maxActiveSessions) {
    throw new AppError(
      ERROR_CODES.SESSION_LIMIT_REACHED,
      `Active session limit reached (${agent.maxActiveSessions})`
    );
  }

  const sessionId = generateSessionId();
  const backendPassword = decrypt(
    agent.backendPasswordEnc
  );
  const userToken = await backend.getUserToken(
    agent.backendUsername,
    backendPassword
  );
  const claim = await prisma.agentTrialClaim.findFirst({
    where: { agentId }, select: { id: true },
  });
  // INIT is also a positive ledger entry. Only real settled payments unlock purchase.
  const creditVersion = creditMetadata(agent.metadata).trial_credit_version;
  const trial = (claim || creditVersion) && !confirmedPayment(
    (await backend.getTransactions(userToken, { type: 'cash_recharge', page_size: 100 })).items,
    agent.backendUserId
  ) ? { quantity: input.quantity ?? 1 } : undefined;
  if (trial && env.TRIAL_PAUSED_AGENT_IDS.has(String(agentId))) {
    throw new AppError(ERROR_CODES.TRIAL_NOT_ELIGIBLE, 'Trial access is paused. Contact support for review.');
  }
  if (trial && input.provisioning_mode !== 'existing' && trialCreditExpired(agent.wallet?.trialExpiresAt)) {
    throw new AppError(ERROR_CODES.TRIAL_NOT_ELIGIBLE, 'Trial credit has expired.');
  }
  if (input.provisioning_mode === 'existing') {
    const product =
      input.session_type === SESSION_TYPE.DYNAMIC
        ? await lookupProductInfo(
            userToken,
            input.product_no,
            input.session_type,
            { checkPrice: false }
          )
        : undefined;
    if (product && toPublicDynamicProductNo(product.backendProductNo) === PUBLIC_DYNAMIC_2_PRODUCT_NO) {
      const state = await backend.checkDynamic2Attachment(userToken, agent.backendUserId);
      if (state !== 'check_on_extract') {
        throw new AppError(
          ERROR_CODES.EXISTING_RESOURCE_UNAVAILABLE,
          state === 'not_opened'
            ? 'No existing dynamic resource is set up for this product. No session or order was created. Check your balance and obtain owner approval before using purchase mode with a new Idempotency-Key.'
            : 'The existing dynamic resource is disabled. No session or order was created. Contact support for a review.',
          { reason: state, provisioning_mode: 'existing', product_no: PUBLIC_DYNAMIC_2_PRODUCT_NO }
        );
      }
    }
    const session = await createBudgetedSession(agentId, 0, {
        sessionId,
        agentId,
        sessionType: input.session_type,
        status: SESSION_STATUS.CREATING,
        proxyProtocol: input.protocol,
        countryCode: input.country_code,
        cityCode: input.city_code,
        ispType: input.isp_type,
        rotationMode: input.rotation_mode,
        continuity: input.continuity,
        rotationIntervalSec: input.rotation_interval_sec,
        identityId: input.identity_id,
        identityPool: input.identity_pool,
        backendProductNo: product?.backendProductNo ?? input.product_no,
        backendOrderNo: input.resource_id,
        provisioningMode: 'existing',
      }, trial, undefined, creditVersion);

    provisionExistingSessionAsync(
      session.id,
      agent,
      input,
      product
    ).catch((err) => {
      console.error(
        `Async existing-resource provision failed for ${sessionId}:`,
        err
      );
    });

    return {
      session_id: sessionId,
      session_type: input.session_type,
      status: SESSION_STATUS.CREATING,
      provisioning_mode: 'existing',
      billing: {
        estimated_charge_usd: 0,
        currency: 'USD',
        resource_source: 'existing',
      },
      message:
        'Attaching an existing resource. Poll GET /v1/sessions/:id only while status is creating. On error, stop and check health.last_error_type.',
      created_at: session.createdAt.toISOString(),
    };
  }
  const product = await lookupProductInfo(
    userToken,
    input.product_no,
    input.session_type
  );
  assertProjectSelection(
    Boolean(product.projectRequired),
    product.validProjectIds ?? [],
    input.project_id
  );
  if (input.session_type === SESSION_TYPE.STATIC) {
    assertStaticOrderTerms(input, product);
    if (!isStaticProfitMode()) {
      assertPriceMatches(product.price, product.upstreamPrice ?? product.price);
    }
  }
  await retireExpiredGrant(agent);
  // Fetch before taking the budget lock. The order service still checks the
  // balance again when purchasing, since other requests may spend it meanwhile.
  const dynamic = input.session_type === SESSION_TYPE.DYNAMIC;
  const unitProfitUsd = dynamic ? getDynamicProfitUsd() : getStaticProfitUsd();
  const [rate, balanceCny] = await Promise.all([
    backend.getUsdtRate(userToken),
    dynamic || unitProfitUsd > 0 ? backend.getBalance(userToken) : undefined,
  ]);
  const exchangeRate = Number(
    rate.effective_rate ?? rate.rate
  );
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Backend exchange rate is unavailable'
    );
  }
  const quantity = input.quantity ?? 1;
  const factor = dynamic ? 1 : staticOrderPriceFactor(product);
  // Match the backend's decimal multiplication for fractional GB. USD cents
  // are for display and budget limits only (e.g. 1.5 CNY × 0.2 GB = 0.3).
  const upstreamTotalCny = dynamic
    ? new Prisma.Decimal(product.price).times(quantity).toNumber()
    : product.price * quantity * factor;
  const profitTotalUsd = unitProfitUsd * quantity * factor;
  const profitCny = profitUsdToCny(profitTotalUsd, exchangeRate);
  const totalChargeCny = Math.round((upstreamTotalCny + profitCny) * 100) / 100;
  const estimatedAmountUsd =
    Math.round(
      ((upstreamTotalCny / exchangeRate) + profitTotalUsd) * 100
    ) / 100;
  const unitPriceUsd = usdWithProfit(
    product.price,
    exchangeRate,
    unitProfitUsd
  );

  const session = await createBudgetedSession(
    agentId,
    estimatedAmountUsd,
    {
        sessionId,
        agentId,
        sessionType: input.session_type,
        status: SESSION_STATUS.CREATING,
        proxyProtocol: input.protocol,
        countryCode: input.country_code,
        cityCode: input.city_code,
        ispType: input.isp_type,
        rotationMode: input.rotation_mode,
        continuity: input.continuity,
        rotationIntervalSec: input.rotation_interval_sec,
        identityId: input.identity_id,
        identityPool: input.identity_pool,
        backendProductNo: product.backendProductNo,
        provisioningMode: 'purchase',
        autoRenew: input.auto_renew === true,
        estimatedChargeUsd: estimatedAmountUsd,
    },
    trial,
    balanceCny,
    creditVersion,
    profitCny > 0 ? totalChargeCny : undefined,
    exchangeRate
  );

  provisionSessionAsync(
    session.id,
    {
      id: agent.id,
      backendUserId: agent.backendUserId,
      backendUsername: agent.backendUsername,
      backendPasswordEnc: agent.backendPasswordEnc,
    },
    input,
    product,
    exchangeRate,
    upstreamTotalCny,
    profitCny,
    profitTotalUsd
  ).catch((err) => {
    console.error(
      `Async provision failed for ${sessionId}:`,
      err
    );
  });

  return {
    session_id: sessionId,
    session_type: input.session_type,
    status: SESSION_STATUS.CREATING,
    provisioning_mode: 'purchase',
    auto_renew: input.auto_renew === true,
    billing: {
      estimated_charge_usd: estimatedAmountUsd,
      currency: 'USD',
      source: 'backend',
      billing_unit:
        input.session_type === SESSION_TYPE.DYNAMIC
          ? 'GB'
          : 'month',
      unit_price_usd: unitPriceUsd,
      quantity,
      months: input.session_type === SESSION_TYPE.STATIC
        ? Math.max(1, Math.ceil(staticTermDays(product) / 30))
        : undefined,
    },
    message:
      'Poll GET /v1/sessions/:id only while status is creating. On error, stop and check health.last_error_type.',
    created_at: session.createdAt.toISOString(),
  };
}

async function provisionExistingSessionAsync(
  sessionDbId: number,
  agent: {
    backendUsername: string | null;
    backendPasswordEnc: string | null;
  },
  input: CreateSessionRequest,
  product?: ProductInfo
): Promise<void> {
  try {
    if (!agent.backendUsername || !agent.backendPasswordEnc) {
      throw new Error('Backend credentials not configured');
    }
    const userToken = await backend.getUserToken(
      agent.backendUsername,
      decrypt(agent.backendPasswordEnc)
    );

    let backendOrderNo = input.resource_id;
    let expiresAt: Date | undefined;
    let proxy;
    if (input.session_type === SESSION_TYPE.DYNAMIC) {
      if (!product) {
        throw new Error('Dynamic product information is missing');
      }
      const result = await backend.extractDynamicProxy(userToken, {
        productNo: product.backendProductNo,
        proxyType: product.proxyType,
        username: undefined,
        protocol: input.protocol,
        quantity: 1,
        validTime: dynamicValidTimeMinutes(input),
        countryCode: input.country_code,
        cityCode: input.city_code,
      }).catch((error: unknown) => {
        // Availability can change after admission. Keep these business
        // rejections scoped to attachment, never to post-purchase extraction.
        if (toPublicDynamicProductNo(product.backendProductNo) === PUBLIC_DYNAMIC_2_PRODUCT_NO &&
            error instanceof AppError && error.code === ERROR_CODES.BACKEND_ERROR &&
            (error.message === '请先开通动态IP池2' || error.message === '动态IP池2流量已用尽')) {
          const code = ERROR_CODES.EXISTING_RESOURCE_UNAVAILABLE;
          throw new AppError(code, getCatalogEntry(code).description);
        }
        throw error;
      });
      proxy = extractProxyInfo(result);
    } else {
      const orders = await backend.getStaticOrders(userToken, {
        page: 1,
        page_size: 100,
        search: input.resource_id,
      });
      const usable = orders.items.filter((item) => {
        const status = String(item.status ?? '').toLowerCase();
        return !['failed', 'cancelled', 'released', 'expired'].includes(status);
      });
      const selected = input.resource_id
        ? usable.find((item) => item.order_no === input.resource_id)
        : usable.find((item) => Boolean(extractProxyInfo(item)));
      if (!selected) {
        throw new Error(
          input.resource_id
            ? `Existing static resource not found: ${input.resource_id}`
            : `No usable existing static resource found. Recharge or ${supportContactLine()}.`
        );
      }
      backendOrderNo = selected.order_no;
      proxy = extractProxyInfo(selected);
      if (selected.expire_time) {
        const parsed = new Date(selected.expire_time);
        if (!Number.isNaN(parsed.getTime())) expiresAt = parsed;
      }
    }

    if (!proxy) {
      throw new Error(
        `Existing resource returned no proxy endpoint. Recharge or ${supportContactLine()}.`
      );
    }
    assertProtocolSupported(input.session_type, input.protocol);
    if (proxy.protocol !== input.protocol) {
      throw new AppError(ERROR_CODES.INVALID_REQUEST, `Requested protocol ${input.protocol} was not returned by the resource`);
    }
    await probeProxyEndpoint(proxy);
    const active = await prisma.agentSession.update({
      where: { id: sessionDbId },
      data: {
        status: SESSION_STATUS.ACTIVE,
        backendOrderNo,
        expiresAt,
        proxyHost: proxy.host,
        proxyPort: proxy.port,
        proxyUsername: proxy.username,
        proxyPasswordEnc: proxy.password
          ? encrypt(proxy.password)
          : undefined,
        proxyProtocol: proxy.protocol,
      },
    });
    await recordProvisioningOutcome(active.agentId, active.sessionId, 'active');
  } catch (err) {
    console.error(
      `[provision-existing] session #${sessionDbId} failed:`,
      err instanceof AppError ? err.code : ERROR_CODES.BACKEND_ERROR
    );
    const failure = provisioningFailure(err);
    const failed = await prisma.agentSession.update({
      where: { id: sessionDbId },
      data: {
        status: SESSION_STATUS.ERROR,
        lastErrorType: failure.code,
      },
    });
    await recordProvisioningOutcome(failed.agentId, failed.sessionId, 'error', failure);
  }
}

export async function lookupProductInfo(
  userToken: string,
  productNo: string,
  sessionType: string,
  { checkPrice = true } = {}
): Promise<ProductInfo> {
  if (sessionType === SESSION_TYPE.DYNAMIC) {
    const products =
      await backend.getDynamicProducts(userToken);
    const publicProductNo = toPublicDynamicProductNo(productNo) ?? productNo;
    const match = products.find((p) => p.type === publicProductNo);
    if (!match) {
      throw new AppError(ERROR_CODES.PRODUCT_NOT_FOUND,
        `Dynamic product not found: ${publicProductNo}`
      );
    }

    let price: number;
    if (isDynamicProfitMode()) {
      if (!(match.price > 0)) {
        throw new AppError(
          ERROR_CODES.BACKEND_ERROR,
          `Upstream dynamic price unavailable for ${publicProductNo}`
        );
      }
      price = match.price;
    } else {
      price = getOpenAgentDynamicPrice();
      if (checkPrice) assertPriceMatches(price, match.price);
    }

    return {
      backendProductNo: match.backendProductNo,
      price,
      proxyType: match.proxyType,
      flow: match.flow,
      duration: match.duration || 1,
      unit: match.unit || 1,
    };
  }

  const products =
    await backend.getStaticProducts(userToken);
  const match = products.find(
    (p) => matchesPublicOrUpstream(productNo, p.productId)
  );
  if (!match) {
    throw new AppError(ERROR_CODES.PRODUCT_NOT_FOUND,
      `Static product not found: ${productNo}`
    );
  }
  if (match.status !== 1 || match.stock <= 0) {
    throw new AppError(
      ERROR_CODES.PRODUCT_OUT_OF_STOCK,
      'No upstream stock for new orders. Choose another product from GET /v1/public/products?in_stock=true.'
    );
  }
  const validProjectIds = projectIds(match.projectList);
  const upstreamPrice = Number(match.price);
  const price = isStaticProfitMode()
    ? (() => {
        if (!(upstreamPrice > 0)) {
          throw new AppError(
            ERROR_CODES.BACKEND_ERROR,
            `Upstream static price unavailable for ${match.productId}`
          );
        }
        return upstreamPrice;
      })()
    : resolveOpenAgentPrice(
        {
          id: match.id,
          productNo: match.productId,
        },
        await getOpenAgentPriceMap([103])
      );
  return {
    backendProductNo: match.productId,
    price,
    proxyType: match.proxyType,
    flow: match.flow ?? 0,
    stock: match.stock,
    country: match.country,
    city: match.city,
    duration: match.duration ?? 30,
    unit: match.unit ?? 1,
    projectId: chooseStaticProjectId(match),
    projectRequired: validProjectIds.length > 0,
    validProjectIds,
    upstreamPrice,
  };
}

function chooseStaticProjectId(product: {
  productType?: number | string;
  projectList?: Record<string, unknown>[];
}): string | undefined {
  const projects = product.projectList ?? [];
  if (!projects.length) return undefined;

  const available =
    projects.find((project) => {
      const stock = Number(
        project.inventory ??
          project.stock ??
          project.count ??
          0
      );
      return !Number.isFinite(stock) || stock > 0;
    }) ?? projects[0];

  const projectId =
    available.code ??
    available.projectId ??
    available.project_id ??
    available.id ??
    available.value;
  return projectId === undefined
    ? undefined
    : String(projectId);
}

async function collectProfitFee(params: {
  agentId: number;
  backendUserId: number;
  profitCny: number;
  profitUsd: number;
  remark: string;
  backendOrderNo?: string;
  sessionDbId?: number;
}): Promise<number> {
  if (!(params.profitCny > 0)) return 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await backend.debitUserProfit(
        params.backendUserId,
        params.profitCny,
        params.remark
      );
      return params.profitCny;
    } catch (err) {
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      console.error(
        `[billing] profit debit failed for agent #${params.agentId}:`,
        (err as Error).message
      );
      void sendOpsAlert(OPS_ALERT_EVENTS.DEBIT_PROVISION_MISMATCH, 'warning', {
        kind: 'profit_debit_failed',
        agent_id: params.agentId,
        backend_user_id: params.backendUserId,
        session_db_id: params.sessionDbId,
        backend_order_no: params.backendOrderNo,
        profit_cny: params.profitCny,
        profit_usd: Math.round(params.profitUsd * 100) / 100,
        error: (err as Error).message,
      });
    }
  }
  return 0;
}

async function provisionSessionAsync(
  sessionDbId: number,
  agent: {
    id: number;
    backendUserId: number | null;
    backendUsername: string | null;
    backendPasswordEnc: string | null;
  },
  input: CreateSessionRequest,
  product: ProductInfo,
  exchangeRate: number,
  totalAmount: number,
  profitCny = 0,
  profitTotalUsd = 0
): Promise<void> {
  let balanceBefore: number | undefined;
  let userToken: string | undefined;
  let backendOrderNo: string | undefined;
  try {
    if (
      !agent.backendUsername ||
      !agent.backendPasswordEnc
    ) {
      throw new Error(
        'Backend credentials not configured'
      );
    }
    if (!agent.backendUserId) {
      throw new Error(
        'Backend user ID not configured'
      );
    }

    const backendPassword = decrypt(
      agent.backendPasswordEnc
    );
    userToken = await backend.getUserToken(
      agent.backendUsername,
      backendPassword
    );
    if (input.session_type === SESSION_TYPE.DYNAMIC) {
      balanceBefore = await backend.getBalance(userToken);
    }

    const qty = input.quantity ?? 1;

    let expiresAt: Date | undefined;

    if (
      input.session_type === SESSION_TYPE.DYNAMIC
    ) {
      const dynOpen = await backend.openDynamicProxy(
        userToken,
        {
          productNo: product.backendProductNo,
          proxyType: product.proxyType,
          flow: qty,
          maxFlowLimit: qty,
          username: agent.backendUsername,
          userId: agent.backendUserId,
          unitPrice: product.price,
          totalAmount,
          remark:
            `Agent session (agentId=${agent.id})`,
        }
      );
      backendOrderNo = dynOpen.order_no;
      let proxy = extractProxyInfo(dynOpen.payload);
      if (!proxy) {
        const dynExtract =
          await backend.extractDynamicProxy(
            userToken,
            {
              productNo: product.backendProductNo,
              proxyType: product.proxyType,
              username: undefined,
              protocol: input.protocol,
              quantity: 1,
              validTime:
                dynamicValidTimeMinutes(input),
              countryCode: input.country_code,
              cityCode: input.city_code,
            }
          );
        proxy = extractProxyInfo(dynExtract);
      }
      if (!proxy) {
        throw new Error(
          'Dynamic proxy extraction returned no proxy endpoint'
        );
      }
      if (proxy.protocol !== input.protocol) {
        throw new AppError(ERROR_CODES.INVALID_REQUEST, `Requested protocol ${input.protocol} was not returned by the supplier`);
      }
      await probeProxyEndpoint(proxy);
      await prisma.agentSession.update({
        where: { id: sessionDbId },
        data: proxy
          ? {
              proxyHost: proxy.host,
              proxyPort: proxy.port,
              proxyUsername: proxy.username,
              proxyPasswordEnc: proxy.password
                ? encrypt(proxy.password)
                : undefined,
              proxyProtocol: proxy.protocol,
            }
          : {},
      });
    } else {
      const staticResult =
        await backend.createStaticOrderV2(
          userToken,
          {
            orderType: 'static_proxy',
            poolId: product.backendProductNo,
            userId: agent.backendUserId,
            unitPrice: product.price,
            totalAmount,
            ipCount: qty,
            duration: product.duration,
            unit: product.unit,
            cycleTimes: 1,
            countryCode: product.country,
            cityCode: input.city_code ? product.city : undefined,
            projectId:
              input.project_id ?? product.projectId,
            remark: `Agent session ` +
              `(agentId=${agent.id})`,
          }
      );
      backendOrderNo = staticResult.order_no;
      await prisma.agentSession.update({
        where: { id: sessionDbId },
        data: { backendOrderNo },
      });
      const proxy = await waitForStaticProxy(
        userToken,
        staticResult.order_no,
        staticResult.payload
      );
      if (!proxy) {
        throw new Error(
          'Static order creation returned no proxy endpoint'
        );
      }
      if (proxy.protocol !== input.protocol) {
        throw new AppError(
          ERROR_CODES.INVALID_REQUEST,
          `Requested protocol ${input.protocol} was not returned by the supplier`
        );
      }
      await probeProxyEndpoint(proxy);
      await prisma.agentSession.update({
        where: { id: sessionDbId },
        data: {
          proxyHost: proxy.host,
          proxyPort: proxy.port,
          proxyUsername: proxy.username,
          proxyPasswordEnc: proxy.password
            ? encrypt(proxy.password)
            : undefined,
          proxyProtocol: proxy.protocol,
        },
      });
      expiresAt = new Date(Date.now() + staticTermDays(product) * DAY);
      if (backend.getStaticOrders) {
        try {
          const details=await backend.getStaticOrders(userToken,{search:backendOrderNo,page_size:10});
          expiresAt=instanceExpiry(details.items,backendOrderNo,proxy.host,proxy.port) ?? expiresAt;
        } catch { console.warn('Static lease expiry requires synchronization',sessionDbId); }
      }
    }

    if (!backendOrderNo) throw new Error('Backend order number is missing');
    const actualUpstreamChargeCny = await waitForTransactionDebit(userToken, backendOrderNo);
    const collectedProfitCny = await collectProfitFee({
      agentId: agent.id,
      backendUserId: agent.backendUserId,
      profitCny,
      profitUsd: profitTotalUsd,
      remark: `NexaLayer service fee (order=${backendOrderNo}, sessionDbId=${sessionDbId})`,
      backendOrderNo,
      sessionDbId,
    });
    const actualChargeCny =
      Math.round((actualUpstreamChargeCny + collectedProfitCny) * 100) / 100;
    const actualChargeUsd = Math.round((actualChargeCny / exchangeRate) * 100) / 100;

    const active = await prisma.agentSession.update({
      where: { id: sessionDbId },
      data: {
        status: SESSION_STATUS.ACTIVE,
        backendOrderNo,
        expiresAt,
        estimatedChargeUsd: actualChargeUsd,
        confirmedProvisioningUsd: actualChargeUsd,
      },
    });
    await recordProvisioningOutcome(active.agentId, active.sessionId, 'active');
  } catch (err) {
    console.error(
      `[provision] session #${sessionDbId} failed:`,
      (err as Error).message
    );
    const failure = provisioningFailure(err);
    const uncertainOrder = [ERROR_CODES.BACKEND_ERROR, ERROR_CODES.BACKEND_TIMEOUT].some((code) => code === failure.code);
    if (input.session_type === SESSION_TYPE.STATIC && (backendOrderNo || uncertainOrder)) {
      // The backend can still fulfill or refund the order after polling fails.
      // An account balance delta cannot identify this session's debit.
      void sendOpsAlert(OPS_ALERT_EVENTS.DEBIT_PROVISION_MISMATCH, 'critical', {
        session_db_id: sessionDbId,
        agent_id: agent.id,
        backend_order_no: backendOrderNo,
        kind: 'static_provisioning_requires_reconciliation',
      }, { dedupeKey: `session:${sessionDbId}` });
    }

    // A rejected open has no debit. A concurrent purchase by the same account
    // must not turn a balance change into a refund for this failed request.
    const rejectedBeforeOrder = input.session_type === SESSION_TYPE.DYNAMIC &&
      !backendOrderNo && failure.code === ERROR_CODES.INSUFFICIENT_BALANCE;
    let refundedCny = 0;
    if (!rejectedBeforeOrder && userToken && balanceBefore !== undefined && agent.backendUserId) {
      try {
        const balanceAfter = await backend.getBalance(userToken);
        const chargedCny = refundableCharge(balanceBefore, balanceAfter);
        if ((err as Error).message.startsWith('Billing transaction not found')) {
          void sendOpsAlert(OPS_ALERT_EVENTS.DEBIT_PROVISION_MISMATCH, 'critical', {
            session_db_id: sessionDbId,
            agent_id: agent.id,
            kind: 'provisioned_without_debit_record',
            balance_delta_cny: chargedCny,
          }, { dedupeKey: `session:${sessionDbId}` });
        }
        if (chargedCny > 0) {
          await backend.refundUserBalance(
            agent.backendUserId,
            chargedCny,
            `Automatic refund for failed NexaLayer session ${sessionDbId}`
          );
          refundedCny = chargedCny;
        }
      } catch (refundError) {
        console.error(
          `[provision] automatic refund failed for session #${sessionDbId}:`,
          (refundError as Error).message
        );
        void sendOpsAlert(OPS_ALERT_EVENTS.DEBIT_PROVISION_MISMATCH, 'critical', {
          session_db_id: sessionDbId,
          agent_id: agent.id,
          kind: 'charged_but_not_provisioned_refund_failed',
          provision_error: (err as Error).message.slice(0, 200),
          action: 'Check the balance delta and refund manually after review.',
        }, { dedupeKey: `session:${sessionDbId}` });
      }
    }
    const failed = await prisma.agentSession.update({
      where: { id: sessionDbId },
      data: {
        status: SESSION_STATUS.ERROR,
        backendOrderNo,
        estimatedChargeUsd: rejectedBeforeOrder || refundedCny > 0 ? 0 : undefined,
        lastErrorType: failure.code,
      },
    });
    await recordProvisioningOutcome(failed.agentId, failed.sessionId, 'error', failure);
  }
}

async function waitForTransactionDebit(userToken: string, orderNo: string): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const transactions = await backend.getTransactions(userToken, {
      page: 1,
      page_size: 50,
      order_no: orderNo,
    });
    const debit = transactionDebitCny(transactions.items, orderNo);
    if (debit !== null) return debit;
    await sleep(500 * (attempt + 1));
  }
  throw new Error(`Billing transaction not found for ${orderNo}`);
}

async function waitForStaticProxy(
  userToken: string,
  orderNo: string,
  initialPayload: Record<string, unknown>
): Promise<{
  host: string;
  port: number;
  username: string | null;
  password: string | null;
  protocol: string;
} | null> {
  const initial = extractProxyInfo(initialPayload);
  if (initial) return initial;

  const deadline =
    Date.now() + STATIC_ORDER_READY_TIMEOUT_MS;
  let lastStatus = String(
    initialPayload.status ?? 'unknown'
  );

  while (Date.now() < deadline) {
    const orders = await backend.getStaticOrders(
      userToken,
      {
        page: 1,
        page_size: 10,
        search: orderNo,
      }
    );
    const matching =
      orders.items.find(
        (item) => {
          const record =
            item as unknown as Record<string, unknown>;
          return (
            item.order_no === orderNo ||
            record.orderNo === orderNo
          );
        }
      );
    if (matching) {
      const record =
        matching as unknown as Record<string, unknown>;
      lastStatus = String(
        matching.status ??
          record.effective_status ??
          lastStatus
      );
      if (['failed', 'cancelled', 'released'].includes(lastStatus)) {
        throw mapBackendError(422, String(record.processing_message ?? 'The upstream static order failed.'));
      }
      const proxy = extractProxyInfo(matching);
      if (proxy) return proxy;
    }
    await sleep(STATIC_ORDER_POLL_MS);
  }

  throw new AppError(
    ERROR_CODES.BACKEND_TIMEOUT,
    'Static order confirmation timed out. The upstream order may still complete. Check its status before placing another order.'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function dynamicValidTimeMinutes(input: {
  rotation_interval_sec: number;
}): number {
  if (input.rotation_interval_sec > 0) {
    return Math.min(
      89,
      Math.max(
        1,
        Math.ceil(input.rotation_interval_sec / 60)
      )
    );
  }
  return 5;
}

export async function getSession(
  agentId: number,
  sessionId: string,
  includeCredentials = false
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
  });

  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  if (includeCredentials && effectiveStatus(session) === SESSION_STATUS.ACTIVE && session.continuity === 'strict') {
    if (session.exitContinuityLost) {
      throw new AppError(ERROR_CODES.EXIT_IP_CHANGED, 'The session exit IP changed. Restart the workflow with a new exit.', {
        exit_observation: formatExitObservation(session),
      });
    }
    if (!exitObservationEnabled() || !session.exitIp || session.exitProbeError) {
      throw new AppError(ERROR_CODES.EXIT_IP_UNVERIFIED, 'The session exit IP could not be verified.', {
        exit_observation: formatExitObservation(session),
      });
    }
  }

  const formatted = formatSession(
    session,
    includeCredentials
  );
  if (
    session.sessionType === SESSION_TYPE.DYNAMIC &&
    session.backendProductNo
  ) {
    try {
      return {
        ...formatted,
        usage: await getSessionUsage(agentId, sessionId),
      };
    } catch (error) {
      console.error(
        `[usage] live refresh failed for ${sessionId}:`,
        (error as Error).message
      );
    }
  }
  return formatted;
}

export async function listSessions(
  agentId: number,
  query: ListSessionsQuery
) {
  const where: Record<string, unknown> = { agentId };
  const now = new Date();
  if (query.status === 'active') Object.assign(where,{status:'active',OR:[{expiresAt:null},{expiresAt:{gt:now}}]});
  else if (query.status === 'expired') where.OR=[{status:'expired'},{status:'active',expiresAt:{lte:now}}];
  else if (query.status) where.status = query.status;
  if (query.session_type) {
    where.sessionType = query.session_type;
  }

  const [sessions, total] = await Promise.all([
    prisma.agentSession.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.page_size,
      take: query.page_size,
    }),
    prisma.agentSession.count({ where }),
  ]);

  return {
    items: sessions.map((session) => formatSession(session, false)),
    total,
    page: query.page,
    page_size: query.page_size,
  };
}

export async function getSessionUsage(
  agentId: number,
  sessionId: string,
  options: { taskId?: string; sessionOnly?: boolean } = {}
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
  });
  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  const attribution = await readUsageAttribution(session, options.taskId);
  let traffic = {
    total_gb: 0,
    used_gb: Number(session.bytesUsed) / 1024 ** 3,
    remaining_gb: 0,
    usage_percentage: 0,
    today_gb: 0,
    current_month_gb: 0,
    last_month_gb: 0,
    source: 'reported_events',
  };

  if (
    !options.sessionOnly && !options.taskId &&
    session.sessionType === SESSION_TYPE.DYNAMIC &&
    session.backendProductNo
  ) {
    const agent = await prisma.agentApp.findUnique({
      where: { id: agentId },
    });
    if (!agent?.backendUsername || !agent.backendPasswordEnc) {
      throw new AppError(
        ERROR_CODES.BACKEND_ERROR,
        'Backend credentials missing'
      );
    }
    const userToken = await backend.getUserToken(
      agent.backendUsername,
      decrypt(agent.backendPasswordEnc)
    );
    const upstream = await backend.getDynamicResourceUsage(
      userToken,
      session.backendProductNo
    );
    traffic = {
      ...upstream,
      usage_percentage:
        upstream.total_gb > 0
          ? Math.round(
              (upstream.used_gb / upstream.total_gb) *
                10_000
            ) / 100
          : 0,
      source: 'backend_account_product',
    };
    if (upstream.used_gb > 0) {
      void recordFirstRealTraffic({
        agentId,
        sessionId: session.sessionId,
        usedGb: upstream.used_gb,
        source: 'session_usage',
      }).catch(() => undefined);
    }
  } else if (session.bytesUsed > 0n) {
    void recordFirstRealTraffic({
      agentId,
      sessionId: session.sessionId,
      reportedBytes: Number(session.bytesUsed),
      source: 'session_usage',
    }).catch(() => undefined);
  }

  return {
    session_id: session.sessionId,
    exit_observation: formatExitObservation(session),
    traffic,
    requests: {
      total: session.requestsCount,
    },
    reported_bytes: Number(session.bytesUsed),
    attribution,
    period: {
      start: session.createdAt.toISOString(),
      end: session.expiresAt?.toISOString() ?? null,
    },
  };
}

export async function rotateSession(
  agentId: number,
  sessionId: string,
  reason: string,
  includeCredentials = false
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
  });

  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  if (effectiveStatus(session) !== SESSION_STATUS.ACTIVE) {
    throw new AppError(
      ERROR_CODES.SESSION_EXPIRED,
      `Cannot rotate session in ${session.status} status`
    );
  }

  if (
    session.sessionType !== SESSION_TYPE.DYNAMIC
  ) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Only dynamic sessions support rotate. Renew or recreate static sessions instead.'
    );
  }

  if (!session.backendProductNo) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'No backend product associated'
    );
  }

  await prisma.agentSession.update({
    where: { id: session.id },
    data: {
      status: SESSION_STATUS.ROTATING,
      lastRotateReason: reason,
    },
  });

  try {
    const agent = await prisma.agentApp.findUnique({
      where: { id: agentId },
    });
    if (
      !agent?.backendUsername ||
      !agent.backendPasswordEnc
    ) {
      throw new AppError(
        ERROR_CODES.BACKEND_ERROR,
        'Backend credentials missing'
      );
    }

    const backendPassword = decrypt(
      agent.backendPasswordEnc
    );
    const userToken = await backend.getUserToken(
      agent.backendUsername,
      backendPassword
    );
    const product = await lookupProductInfo(
      userToken,
      session.backendProductNo,
      session.sessionType,
      { checkPrice: false }
    );
    const result = await backend.extractDynamicProxy(
      userToken,
      {
        productNo: product.backendProductNo,
        proxyType: product.proxyType,
        username: undefined,
        protocol: session.proxyProtocol,
        quantity: 1,
        validTime: dynamicValidTimeMinutes({
          rotation_interval_sec:
            session.rotationIntervalSec,
        }),
        countryCode: session.countryCode ?? undefined,
        cityCode: session.cityCode ?? undefined,
      }
    );

    const proxyInfo = extractProxyInfo(result);
    if (!proxyInfo) {
      throw new Error(
        'Dynamic proxy rotation returned no proxy endpoint'
      );
    }

    await prisma.agentSession.update({
      where: { id: session.id },
      data: {
        status: SESSION_STATUS.ACTIVE,
        proxyHost: proxyInfo.host,
        proxyPort: proxyInfo.port,
        proxyUsername:
          proxyInfo.username ??
          session.proxyUsername,
        proxyPasswordEnc: proxyInfo.password
          ? encrypt(proxyInfo.password)
          : session.proxyPasswordEnc,
        proxyProtocol: proxyInfo.protocol,
        exitIp: null,
        exitCheckedAt: null,
        exitProbeError: null,
        exitContinuityLost: false,
        lastRotatedAt: new Date(),
        lastRotateReason: reason,
      },
    });

    const updated = await prisma.agentSession.findUnique({
      where: { id: session.id },
    });

    return formatSession(updated!, includeCredentials);
  } catch (err) {
    await prisma.agentSession.update({
      where: { id: session.id },
      data: {
        status: SESSION_STATUS.ACTIVE,
        lastErrorType: (err as Error).message.slice(
          0,
          50
        ),
      },
    });
    throw err;
  }
}

export async function terminateSession(
  agentId: number,
  sessionId: string
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
  });

  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  // Idempotent repeat: report the original stop time, not a new one.
  if (session.status === SESSION_STATUS.TERMINATED) {
    const job = await prisma.upstreamCleanupJob.findUnique({ where: { sessionId: session.sessionId } });
    const stoppedAt = (job?.billingStoppedAt ?? session.updatedAt).toISOString();
    return {
      session_id: session.sessionId,
      status: SESSION_STATUS.TERMINATED,
      terminated_at: stoppedAt,
      billing_stopped_at: stoppedAt,
      ...(job ? { upstream_cleanup: { status: job.status === 'done' ? 'released' : job.status === 'failed' ? 'retry_pending_manual' : 'retry_scheduled', billing_stopped_at: stoppedAt, next_attempt_at: job.status === 'pending' ? job.nextAttemptAt.toISOString() : null } } : {}),
    };
  }

  // Billing stops at the first terminate attempt, even if the upstream
  // release fails; the release is then retried in the background.
  const terminateAttemptAt = new Date();
  let upstreamCleanup: Record<string, unknown> | undefined;
  if (shouldReleaseStaticResource(session)) {
    try {
      await backend.releaseZtProxyStaticOrder(session.backendOrderNo!);
      upstreamCleanup = { status: 'released' };
    } catch (error) {
      console.error(`[terminate] static cleanup failed for ${session.sessionId}:`, redactString((error as Error).message).value);
      try {
        const scheduled = await scheduleUpstreamCleanup({
          agentId,
          sessionId: session.sessionId,
          backendOrderNo: session.backendOrderNo!,
          error,
          billingStoppedAt: terminateAttemptAt,
        });
        upstreamCleanup = { status: 'retry_scheduled', ...scheduled };
      } catch (scheduleError) {
        console.error(`[terminate] could not schedule cleanup for ${session.sessionId}:`, (scheduleError as Error).message);
        upstreamCleanup = { status: 'retry_pending_manual' };
      }
    }
  }

  await prisma.agentSession.update({
    where: { id: session.id },
    data: { status: SESSION_STATUS.TERMINATED },
  });

  return {
    session_id: session.sessionId,
    status: SESSION_STATUS.TERMINATED,
    terminated_at: terminateAttemptAt.toISOString(),
    billing_stopped_at: terminateAttemptAt.toISOString(),
    ...(upstreamCleanup ? { upstream_cleanup: upstreamCleanup } : {}),
  };
}

export async function setAutoRenew(agentId: number, sessionId: string, enabled: boolean) {
  const changed = await prisma.agentSession.updateMany({
    where: {
      agentId,
      sessionId,
      sessionType: 'static',
      provisioningMode: 'purchase',
      ...(enabled
        ? { status: 'active', expiresAt: { gt: new Date() }, backendOrderNo: { not: null } }
        : {}),
    },
    data: { autoRenew: enabled },
  });
  if (!changed.count)
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      'An active purchased static IP is required to enable auto-renew.'
    );
  return { session_id: sessionId, auto_renew: enabled };
}

export async function renewSession(
  agentId: number,
  sessionId: string,
  duration: number,
  _key?: string,
  automatic = false,
  quoteOnly = false,
  maxUsd?: number
) {
  const session = await prisma.agentSession.findFirst({
    where: { agentId, sessionId },
    include: { agent: { include: { wallet: true } } },
  });
  if (!session) throw new AppError(ERROR_CODES.SESSION_NOT_FOUND, 'Session not found');
  const { agent, backendOrderNo: order, expiresAt: end, backendProductNo: product } = session;
  if (
    !end ||
    !order ||
    !product ||
    session.sessionType !== 'static' ||
    session.provisioningMode !== 'purchase' ||
    !['active', 'expired'].includes(session.status) ||
    !session.proxyHost ||
    !session.proxyPort
  )
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Only purchased static sessions can be renewed.');
  if (
    !agent.backendUserId ||
    !agent.backendUsername ||
    !agent.backendPasswordEnc ||
    agent.status !== 'active'
  )
    throw new AppError(ERROR_CODES.ACCOUNT_DISABLED, 'Billing account unavailable.');
  if (session.renewalState === 'pending' || session.renewalState === 'review')
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      'Renewal already submitted. Do not retry while confirmation is pending.'
    );
  if (
    automatic &&
    (!session.autoRenew || end.getTime() <= Date.now() || end.getTime() > Date.now() + 3 * DAY)
  )
    return;
  if (!quoteOnly) await retireExpiredGrant(agent);
  const token = await backend.getUserToken(agent.backendUsername, decrypt(agent.backendPasswordEnc));
  if (
    !quoteOnly &&
    (creditMetadata(agent.metadata).trial_credit_version ||
      (await prisma.agentTrialClaim.findFirst({ where: { agentId }, select: { id: true } }))) &&
    !confirmedPayment(
      (await backend.getTransactions(token, { type: 'cash_recharge', page_size: 100 })).items,
      agent.backendUserId
    )
  )
    throw new AppError(ERROR_CODES.TRIAL_NOT_ELIGIBLE, 'Static renewal requires funded credits.');
  const [orders, rate, balance, products] = await Promise.all([
    backend.getStaticOrders(token, { search: order, page_size: 10 }),
    backend.getUsdtRate(token),
    backend.getBalance(token),
    backend.getStaticProducts(token),
  ]);
  const lease = orders.items.find((x) => x.order_no === order) as
    | { instances?: { renewal_block_reason?: string }[] }
    | undefined;
  const block = lease?.instances?.[0]?.renewal_block_reason;
  if (block === 'expired')
    throw new AppError(
      ERROR_CODES.SESSION_EXPIRED,
      'Renewal window closed. Contact support for this IP.'
    );
  if (block)
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'Original IP unavailable. Contact support.');
  const actual = instanceExpiry(orders.items, order, session.proxyHost, session.proxyPort);
  if (!actual)
    throw new AppError(
      ERROR_CODES.INVALID_REQUEST,
      'Could not verify the single original IP and port. Contact support.'
    );
  if (!quoteOnly && Math.abs(actual.getTime() - end.getTime()) > 60000) {
    await prisma.agentSession.updateMany({
      where: {
        id: session.id,
        expiresAt: end,
        renewalState: null,
        status: { in: ['active', 'expired'] },
      },
      data: { expiresAt: actual, status: actual.getTime() <= Date.now() ? 'expired' : 'active' },
    });
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, 'Expiry changed. Refresh before renewing.');
  }
  if (automatic && actual.getTime() <= Date.now()) return;
  const price = Number(products.find((p) => matchesPublicOrUpstream(product, p.productId))?.price);
  const fx = Number(rate.effective_rate ?? rate.rate);
  if (!(price > 0 && fx > 0 && [price, fx, balance].every(Number.isFinite)))
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Renewal quote unavailable.');
  const fee = getStaticProfitUsd() * duration;
  const feeCny = profitUsdToCny(fee, fx);
  const usd = usdWithProfit(price * duration, fx, fee);
  if (quoteOnly)
    return {
      session_id: sessionId,
      amount_usd: usd,
      duration_days: duration * 30,
      expires_at: actual.toISOString(),
    };
  if (maxUsd !== undefined && usd > maxUsd)
    throw new AppError(ERROR_CODES.INVALID_REQUEST, 'The renewal price changed. Request another quote.');
  const cash = managedGrant(agent) ? (await readManagedBalance(agent, fx)).cash_balance : undefined;
  if (
    (cash !== undefined && cash < usd) ||
    balance < Math.round((price * duration + feeCny) * 100) / 100
  )
    throw new AppError(ERROR_CODES.INSUFFICIENT_BALANCE, 'Insufficient balance for renewal.', {
      required_usd: usd,
    });
  const job = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${agentId})`;
    const current = await tx.agentApp.findUnique({ where: { id: agentId }, select: { metadata: true } });
    const meta = creditMetadata(current?.metadata);
    if (
      meta.trial_credit_pending ||
      meta.trial_credit_version !== creditMetadata(agent.metadata).trial_credit_version
    )
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, 'Balance changed. Please refresh.');
    await assertBudgetAllowsSpend(agentId, usd, tx);
    const claim = await tx.agentSession.updateMany({
      where: {
        id: session.id,
        expiresAt: end,
        backendOrderNo: order,
        agent: { status: 'active', backendUserId: agent.backendUserId },
        status: { in: ['active', 'expired'] },
        OR: [{ renewalState: null }, { renewalState: 'failed' }],
        ...(automatic
          ? {
              autoRenew: true,
              renewalState: null,
              status: 'active',
              AND: [{ expiresAt: { gt: new Date() } }],
            }
          : {}),
      },
      data: { renewalState: 'pending' },
    });
    if (!claim.count)
      throw new AppError(
        ERROR_CODES.INVALID_STATE_TRANSITION,
        'Renewal already submitted or lease changed. Check session status.'
      );
    return tx.sessionRenewal.create({
      data: {
        sessionId: session.id,
        agentId,
        periodEnd: end,
        state: 'submitting',
        amountUsd: usd,
        feeCny,
      },
    });
  });
  // Never retry an ambiguous write, even after a crash or another idempotency key.
  let response;
  try {
    response = await backend.renewStaticOrder(token, {
      userId: agent.backendUserId,
      orderNo: order,
      productNo: product,
      duration,
      country: session.countryCode ?? '',
      city: session.cityCode ?? '',
    });
  } catch (error) {
    const rejected =
      error instanceof AppError &&
      [ERROR_CODES.SESSION_EXPIRED, ERROR_CODES.INSUFFICIENT_BALANCE].some((c) => c === error.code);
    const state = rejected ? 'failed' : 'review';
    await prisma.$transaction([
      prisma.sessionRenewal.update({ where: { id: job.id }, data: { state } }),
      prisma.agentSession.update({ where: { id: session.id }, data: { renewalState: state } }),
    ]);
    throw error;
  }
  const receipt = String(response.renewOrderNo ?? '');
  if (!receipt || response.orderNo !== order) {
    await prisma.$transaction([
      prisma.sessionRenewal.update({ where: { id: job.id }, data: { state: 'review' } }),
      prisma.agentSession.update({ where: { id: session.id }, data: { renewalState: 'review' } }),
    ]);
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Renewal needs review. Do not resubmit.');
  }
  await prisma.sessionRenewal.update({ where: { id: job.id }, data: { state: 'pending', receipt } });
  return {
    session_id: sessionId,
    status: effectiveStatus(session),
    renewal_status: 'pending',
    estimated_charge_usd: usd,
    expires_at: end.toISOString(),
    message: 'Poll the original session. Do not resubmit.',
  };
}

export async function addWhitelist(
  agentId: number,
  sessionId: string,
  ips: string[]
) {
  const session = await prisma.agentSession.findFirst({
    where: { sessionId, agentId },
  });

  if (!session) {
    throw new AppError(
      ERROR_CODES.SESSION_NOT_FOUND,
      'Session not found'
    );
  }

  if (!session.backendOrderNo) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'No backend order associated'
    );
  }

  const agent = await prisma.agentApp.findUnique({
    where: { id: agentId },
  });
  if (
    !agent?.backendUsername ||
    !agent.backendPasswordEnc
  ) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Backend credentials missing'
    );
  }

  const backendPassword = decrypt(
    agent.backendPasswordEnc
  );
  const userToken = await backend.getUserToken(
    agent.backendUsername,
    backendPassword
  );

  await backend.addIpWhitelist(
    userToken,
    session.backendOrderNo,
    ips
  );

  return { session_id: sessionId, whitelisted_ips: ips };
}

function formatSession(
  session: ExitState & {
    autoRenew?: boolean; renewalState?: string|null;
    sessionId: string;
    sessionType: string;
    status: string;
    proxyHost: string | null;
    proxyPort: number | null;
    proxyUsername: string | null;
    proxyPasswordEnc: string | null;
    proxyProtocol: string;
    countryCode: string | null;
    cityCode: string | null;
    ispType: string | null;
    identityId: string | null;
    identityPool: string | null;
    rotationMode: string;
    rotationIntervalSec: number;
    lastRotatedAt: Date | null;
    lastRotateReason: string | null;
    backendOrderNo: string | null;
    provisioningMode: string;
    riskLevel: string;
    healthScore: number;
    successRate: unknown;
    consecutiveFailures: number;
    lastErrorType: string | null;
    totalEvents: number;
    bytesUsed: bigint;
    requestsCount: number;
    expiresAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
  includeCredentials = true
) {
  const exitObservation = formatExitObservation(session);
  includeCredentials = includeCredentials && (session.continuity !== 'strict'
    || (exitObservationEnabled() && !!session.exitIp && !session.exitProbeError && !session.exitContinuityLost));
  return {
    session_id: session.sessionId,
    session_type: session.sessionType,
    status: effectiveStatus(session),
    auto_renew: session.autoRenew ?? false,
    renewal_status: session.renewalState ?? null,
    exit_observation: exitObservation,
    proxy:
      effectiveStatus(session) === SESSION_STATUS.ACTIVE
        ? {
            host: session.proxyHost,
            port: session.proxyPort,
            username: includeCredentials ? session.proxyUsername : undefined,
            password: includeCredentials && session.proxyPasswordEnc
              ? decrypt(session.proxyPasswordEnc)
              : undefined,
            protocol: session.proxyProtocol,
            full_url: includeCredentials ? buildProxyUrl(session) : undefined,
          }
        : undefined,
    location: {
      country_code: session.countryCode,
      city_code: session.cityCode,
      isp_type: session.ispType,
    },
    identity: {
      identity_id: session.identityId,
      identity_pool: session.identityPool,
    },
    rotation: {
      mode: session.rotationMode,
      interval_sec: session.rotationIntervalSec,
      last_rotated_at:
        session.lastRotatedAt?.toISOString(),
      last_reason: session.lastRotateReason,
    },
    health: {
      risk_level: session.riskLevel,
      health_score: session.healthScore,
      success_rate: Number(session.successRate),
      consecutive_failures:
        session.consecutiveFailures,
      last_error_type: session.lastErrorType,
      ...(session.lastErrorType === ERROR_CODES.EXISTING_RESOURCE_UNAVAILABLE ? {
        message: getCatalogEntry(ERROR_CODES.EXISTING_RESOURCE_UNAVAILABLE).description,
        retryable: false,
        suggested_action: 'fix_request',
        next_steps: getCatalogEntry(ERROR_CODES.EXISTING_RESOURCE_UNAVAILABLE).agent_steps,
      } : {}),
      ...(session.lastErrorType === 'PROVISIONING_INCOMPLETE' && session.status === SESSION_STATUS.ERROR ? {
        message: 'This session never finished opening. The review found no order or charge. Stop polling this session.',
        retryable: false,
      } : {}),
      ...(session.lastErrorType === ERROR_CODES.INSUFFICIENT_BALANCE ? {
        message: INSUFFICIENT_BALANCE_MESSAGE,
        billing_url: CONSOLE_BILLING_URL,
      } : {}),
      ...(session.lastErrorType === ERROR_CODES.BACKEND_TIMEOUT ? {
        message: 'Upstream confirmation timed out. Check the existing order before placing another order.',
      } : {}),
      ...(session.lastErrorType === ERROR_CODES.PRODUCT_OUT_OF_STOCK ? {
        message: 'No upstream stock for new orders. Choose another product from GET /v1/public/products?in_stock=true.',
      } : {}),
      total_events: session.totalEvents,
    },
    usage: {
      bytes_used: Number(session.bytesUsed),
      requests_count: session.requestsCount,
    },
    backend_order_no: session.backendOrderNo,
    provisioning_mode: session.provisioningMode,
    expires_at: session.expiresAt?.toISOString(),
    created_at: session.createdAt.toISOString(),
    updated_at: session.updatedAt.toISOString(),
  };
}

function extractProxyInfo(
  rawValue: unknown
):
  | {
      host: string;
      port: number;
      username: string | null;
      password: string | null;
      protocol: string;
    }
  | null {
  if (Array.isArray(rawValue)) {
    for (const item of rawValue) {
      const proxy = extractProxyInfo(item);
      if (proxy) return proxy;
    }
    return null;
  }

  const value = rawValue as Record<string, unknown>;
  if (!value || typeof value !== 'object') {
    return null;
  }

  const directHost =
    (value.host as string | undefined) ??
    (value.ip as string | undefined) ??
    (value.proxy_ip as string | undefined) ??
    (value.proxyIp as string | undefined);
  const directPort =
    value.port ??
    value.proxy_port ??
    value.proxyPort;
  const directUsername =
    (value.username as string | undefined) ??
    (value.user as string | undefined) ??
    (value.proxy_username as string | undefined) ??
    (value.proxyUsername as string | undefined);
  const directPassword =
    (value.password as string | undefined) ??
    (value.pass as string | undefined) ??
    (value.proxy_password as string | undefined) ??
    (value.proxyPassword as string | undefined);
  const directProtocol =
    (value.protocol as string | undefined) ?? 'socks5';

  if (directHost && directPort) {
    return {
      host: directHost,
      port:
        typeof directPort === 'number'
          ? directPort
          : Number(directPort),
      username: directUsername ?? null,
      password: directPassword ?? null,
      protocol: directProtocol,
    };
  }

  const nestedProxy =
    value.proxy as Record<string, unknown> | undefined;
  const nestedCandidates = [
    nestedProxy,
    value.proxy_info,
    value.proxyInfo,
    value.orderInfo,
    value.data,
    value.instances,
    (value.orderInfo as Record<string, unknown> | undefined)
      ?.instances,
  ];
  for (const candidate of nestedCandidates) {
    if (!candidate) continue;
    const proxy = extractProxyInfo(candidate);
    if (proxy) return proxy;
  }

  const proxyList =
    (nestedProxy?.list as unknown[] | undefined) ??
    (value.list as unknown[] | undefined);
  if (
    Array.isArray(proxyList) &&
    typeof proxyList[0] !== 'string'
  ) {
    const proxy = extractProxyInfo(proxyList);
    if (proxy) return proxy;
  }
  const proxyUrl =
    (nestedProxy?.url as string | undefined) ??
    (nestedProxy?.proxyUrl as string | undefined) ??
    (typeof proxyList?.[0] === 'string'
      ? (proxyList[0] as string)
      : undefined) ??
    (value.full_url as string | undefined) ??
    (value.proxy_url as string | undefined);

  if (!proxyUrl) return null;

  const lineProxy = parseProxyLine(proxyUrl);
  if (lineProxy) return lineProxy;

  try {
    const parsed = new URL(proxyUrl);
    return {
      host: parsed.hostname,
      port: Number(parsed.port),
      username: parsed.username
        ? decodeURIComponent(parsed.username)
        : null,
      password: parsed.password
        ? decodeURIComponent(parsed.password)
        : null,
      protocol: parsed.protocol.replace(':', '') || 'socks5',
    };
  } catch {
    return null;
  }
}

function parseProxyLine(line: string):
  | {
      host: string;
      port: number;
      username: string | null;
      password: string | null;
      protocol: string;
    }
  | null {
  const raw = line.trim();
  if (!raw) return null;
  if (raw.includes('://')) return null;

  const atIdx = raw.lastIndexOf('@');
  if (atIdx > 0) {
    const userPass = raw.slice(0, atIdx);
    const hostPort = raw.slice(atIdx + 1);
    const [username, ...passwordParts] =
      userPass.split(':');
    const [host, portText] = hostPort.split(':');
    const port = Number(portText);
    if (host && Number.isFinite(port)) {
      return {
        host,
        port,
        username: username || null,
        password: passwordParts.join(':') || null,
        protocol: 'socks5',
      };
    }
  }

  const parts = raw.split(':');
  if (parts.length >= 4) {
    const [host, portText, username, ...passwordParts] =
      parts;
    const port = Number(portText);
    if (host && Number.isFinite(port)) {
      return {
        host,
        port,
        username: username || null,
        password: passwordParts.join(':') || null,
        protocol: 'socks5',
      };
    }
  }

  return null;
}

function buildProxyUrl(session: {
  proxyHost: string | null;
  proxyPort: number | null;
  proxyUsername: string | null;
  proxyPasswordEnc: string | null;
  proxyProtocol: string;
}): string | null {
  if (!session.proxyHost || !session.proxyPort) {
    return null;
  }

  const protocol = session.proxyProtocol || 'socks5';
  const password = session.proxyPasswordEnc
    ? decrypt(session.proxyPasswordEnc)
    : null;
  const auth =
    session.proxyUsername && password
      ? `${encodeURIComponent(session.proxyUsername)}:` +
        `${encodeURIComponent(password)}@`
      : '';

  return (
    `${protocol}://` +
    `${auth}${session.proxyHost}:${session.proxyPort}`
  );
}
