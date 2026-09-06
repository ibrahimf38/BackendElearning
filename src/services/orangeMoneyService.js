const fetch = global.fetch || require('node-fetch')

/**
 * Service Orange Money WebPay Mali.
 *
 * Environnements :
 *   DEV/Sandbox : ORANGE_MONEY_ENV=dev
 *   Production  : ORANGE_MONEY_ENV=ml
 *
 * Flux :
 *   1. getAccessToken()   → OAuth2 → Bearer token (valide ~90j en sandbox, 1h en prod)
 *   2. initierPaiement()  → POST /webpayment → payment_url + pay_token + notif_token
 *   3. (l'utilisateur paie sur la WebView ou via le simulateur sandbox)
 *   4. orangeMoneyCallback() ou verifierStatut() → confirme le paiement
 *
 * Variables d'env requises :
 *   ORANGE_MONEY_ENV          = dev (sandbox) | ml (production Mali)
 *   ORANGE_MONEY_CLIENT_ID    = votre Client ID du portail Orange Developer
 *   ORANGE_MONEY_CLIENT_SECRET= votre Client Secret
 *   ORANGE_MONEY_MERCHANT_KEY = clé marchande générée depuis MyApps
 *   ORANGE_MONEY_RETURN_URL   = URL de retour après paiement
 *   ORANGE_MONEY_CANCEL_URL   = URL de retour si annulation
 *   ORANGE_MONEY_NOTIF_URL    = URL webhook pour la notification de statut
 *
 * Credentials de test (sandbox) :
 *   Merchant MSISDN : 7701900259  |  Agent Code : 101379  |  PIN : 3631
 *   Subscriber MSISDN : 7701100259  |  PIN : 5304  |  Balance : 1 000 000
 *   Simulateur USSD : https://mpayment.orange-money.com/mpayment-otp/login
 *     Login : 7701900259  |  MDP : MerchantWP00259
 */
class OrangeMoneyService {
  constructor() {
    this.clientId     = process.env.ORANGE_MONEY_CLIENT_ID
    this.clientSecret = process.env.ORANGE_MONEY_CLIENT_SECRET
    this.merchantKey  = process.env.ORANGE_MONEY_MERCHANT_KEY
    this.env          = process.env.ORANGE_MONEY_ENV || 'dev'
    this.returnUrl    = process.env.ORANGE_MONEY_RETURN_URL
    this.cancelUrl    = process.env.ORANGE_MONEY_CANCEL_URL
    this.notifUrl     = process.env.ORANGE_MONEY_NOTIF_URL
    this._tokenCache  = null
  }

  get _tokenUrl() {
    return 'https://api.orange.com/oauth/v3/token'
  }

  get _webpaymentUrl() {
    return `https://api.orange.com/orange-money-webpay/${this.env}/v1/webpayment`
  }

  get _statusUrl() {
    return `https://api.orange.com/orange-money-webpay/${this.env}/v1/transactionstatus`
  }

  /**
   * Récupère un access_token OAuth2.
   * En sandbox, il est valide ~90 jours. En prod, 1 heure.
   * Mis en cache pour éviter les appels inutiles.
   */
  async getAccessToken() {
    if (this._tokenCache && this._tokenCache.expires_at > Date.now()) {
      return this._tokenCache.access_token
    }

    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')

    const res = await fetch(this._tokenUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basic}`,
        'Content-Type':  'application/x-www-form-urlencoded',
        'Accept':        'application/json',
      },
      body: 'grant_type=client_credentials',
    })

    if (!res.ok) {
      const text = await res.text()
      throw new Error(`Orange Money — échec OAuth2 (${res.status}): ${text}`)
    }

    const data = await res.json()
    // expires_in en secondes (3600 en prod, ~7776000 en sandbox)
    const expiresIn = parseInt(data.expires_in, 10) || 3600
    this._tokenCache = {
      access_token: data.access_token,
      expires_at: Date.now() + (expiresIn - 60) * 1000,
    }
    console.log(`🔐 Orange Money — token renouvelé (expire dans ${Math.round(expiresIn / 3600)}h)`)
    return data.access_token
  }

  /**
   * Initie un paiement WebPay.
   *
   * @param {Object} params
   * @param {string} params.orderId    - Référence unique (max 30 chars) = notre id_transaction
   * @param {number} params.amount     - Montant en FCFA (OUV en sandbox)
   * @param {string} params.reference  - Nom marchand affiché (max 30 chars)
   *
   * @returns {Promise<{paymentUrl, payToken, notifToken}>}
   *   paymentUrl → à ouvrir dans la WebView Flutter
   *   payToken   → à stocker pour vérification de statut
   *   notifToken → à comparer avec le token reçu dans le webhook
   */
  async initierPaiement({ orderId, amount, reference }) {
    const token = await this.getAccessToken()

    const body = {
      merchant_key: this.merchantKey,
      currency:     this.env === 'dev' ? 'OUV' : 'XOF', // OUV en sandbox, XOF en prod Mali
      order_id:     orderId.substring(0, 30),            // max 30 chars
      amount,
      return_url:   this.returnUrl,
      cancel_url:   this.cancelUrl,
      notif_url:    this.notifUrl,
      lang:         'fr',
      // NOTE: Orange Money WebPay rejette les caractères accentués et les
      // tirets spéciaux (—) dans "reference" (code 24 "Invalid body field").
      // On reste donc en ASCII simple ici.
      reference:    (reference || 'Abonnement Mali Kalan').substring(0, 30),
    }

    const res = await fetch(this._webpaymentUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept':        'application/json',
        'Content-Type':  'application/json',
      },
      body: JSON.stringify(body),
    })

    const data = await res.json().catch(() => ({}))

    if (!res.ok || !data.payment_url) {
      if (res.status === 401) this._tokenCache = null
      throw new Error(
        `Orange Money — échec initialisation paiement (${res.status}): ${JSON.stringify(data)}`
      )
    }

    console.log(`💳 Orange Money — paiement initié (order: ${orderId})`)
    return {
      paymentUrl: data.payment_url,
      payToken:   data.pay_token,
      notifToken: data.notif_token,
    }
  }

  /**
   * Vérifie le statut d'une transaction WebPay.
   * Statuts possibles : INITIATED | PENDING | EXPIRED | SUCCESS | FAILED
   *
   * @param {Object} params
   * @param {string} params.orderId  - Notre id_transaction
   * @param {number} params.amount   - Montant
   * @param {string} params.payToken - pay_token reçu lors de l'initiation
   *
   * @returns {Promise<{status: string, txnid: string|null, raw: Object}>}
   */
  async verifierStatut({ orderId, amount, payToken }) {
    const token = await this.getAccessToken()

    const res = await fetch(this._statusUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept':        'application/json',
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        order_id:  orderId,
        amount,
        pay_token: payToken,
      }),
    })

    const data = await res.json().catch(() => ({}))

    if (!res.ok) {
      if (res.status === 401) this._tokenCache = null
      throw new Error(
        `Orange Money — échec vérification statut (${res.status}): ${JSON.stringify(data)}`
      )
    }

    return {
      status: data.status || 'PENDING',
      txnid:  data.txnid  || null,
      raw:    data,
    }
  }

  /**
   * Valide l'authenticité d'une notification webhook Orange Money.
   * Compare le notif_token reçu avec celui stocké lors de l'initiation.
   *
   * @param {string} receivedNotifToken  - Token reçu dans le body du webhook
   * @param {string} storedNotifToken    - Token stocké en base lors de l'initiation
   * @returns {boolean}
   */
  validateNotification(receivedNotifToken, storedNotifToken) {
    if (!receivedNotifToken || !storedNotifToken) return false
    return receivedNotifToken === storedNotifToken
  }
}

module.exports = new OrangeMoneyService()