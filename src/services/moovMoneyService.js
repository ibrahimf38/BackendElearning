const fetch = global.fetch || require('node-fetch')

/**
 * Service d'intégration Moov Money Mali (environnement de TEST).
 *
 * Conforme à la spec Huawei "Moov Money MM FRS - Integration with
 * Merchant" (v1.1) + collection Postman fournie par Moov.
 *
 * Endpoints :
 *   - QueryCustomerStatus                   (command-id: process-check-subscriber)
 *   - CustomerPayOnlineMerchant              (command-id: mror-transaction-ussd)
 *   - OnlineMerchantTransferMoneytoCustomer  (command-id: transfer-api-transaction)
 *   - SearchTransactionByExtID               (command-id: process-check-transaction)
 *
 * Authentification : Authorization: Bearer <base64(username:password)>
 * (PAS "Basic" — la doc générique parle de Basic, mais la collection
 * Postman réellement fournie par Moov utilise bien "Bearer").
 *
 * Codes de statut de la réponse ("status") — tableau §3.6.1 de la spec :
 *   "0"  = SUCCESS
 *   "12" = FAILED
 *   "15" = UNKNOWN (transaction encore en cours / pas trouvée)
 *
 * Variables d'env requises :
 *   MOOV_MONEY_USERNAME     = SITESCOLAIRE
 *   MOOV_MONEY_PASSWORD     = Moov@2026!
 *   MOOV_MONEY_SHORTCODE    = 99789716   (gardé pour info/logs — la spec
 *                                          ne le demande dans aucun body)
 *   MOOV_MONEY_BASE_URL     = https://testbed.moovmoney.ml:38443 pro https://api.moovmoney.ml:38443/
 *   (en production, remplacer BASE_URL par l'URL de prod fournie par Moov)
 */
class MoovMoneyService {
  constructor() {
    this.username  = process.env.MOOV_MONEY_USERNAME
    this.password  = process.env.MOOV_MONEY_PASSWORD
    this.shortcode = process.env.MOOV_MONEY_SHORTCODE
    this.baseUrl   = process.env.MOOV_MONEY_BASE_URL
                     || 'https://api.moovmoney.ml:38443/'
  }

  get _isConfigured() {
    return !!(this.username && this.password)
  }

  /**
   * Token Bearer = base64(username:password).
   * NOTE: la spec générique dit "Basic Auth", mais la collection Postman
   * réelle envoie ce même base64 avec le préfixe "Bearer" — c'est ce
   * format qui fonctionne réellement contre l'API Moov.
   */
  _bearerToken() {
    return Buffer.from(`${this.username}:${this.password}`).toString('base64')
  }

  /**
   * Headers communs à tous les appels Moov Money.
   * `commandId` est OBLIGATOIRE et différent par endpoint (voir spec).
   */
  _headers(commandId) {
    return {
      'Authorization': `Bearer ${this._bearerToken()}`,
      'command-id':    commandId,
      'Content-Type':  'application/json',
      'Accept':        'application/json',
    }
  }

  /**
   * Normalise le statut renvoyé par Moov (toujours "0"/"12"/"15" —
   * jamais "SUCCESS"/"FAILED" en toutes lettres, contrairement à ce
   * que l'ancienne version de ce fichier supposait).
   */
  _normalizeStatus(rawStatus) {
    if (rawStatus === '0') return 'SUCCESS'
    if (rawStatus === '12') return 'FAILED'
    return 'PENDING' // "15" (UNKNOWN) ou absent -> toujours en cours
  }

  /**
   * Vérifie si un numéro Moov Money est actif et peut effectuer des paiements.
   *
   * @param {string} telephone - Numéro sans indicatif (ex: 95100553)
   * @returns {Promise<{isActive: boolean, raw: Object}>}
   */
  async queryCustomerStatus(telephone) {
    const requestId = `CHK-${Date.now()}`

    const res = await fetch(`${this.baseUrl}/apiaccess/QueryCustomerStatus`, {
      method: 'POST',
      headers: this._headers('process-check-subscriber'),
      body: JSON.stringify({
        'request-id':   requestId,
        'destination':  telephone,
        'extended-data': {},
      }),
    })

    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(`Moov QueryStatus — échec (${res.status}): ${JSON.stringify(data)}`)
    }

    let subscriberDetails = null
    try {
      const raw = data?.['extended-data']?.data?.['subscriber-details']
      subscriberDetails = raw ? JSON.parse(raw) : null
    } catch (_) {
      subscriberDetails = null
    }

    const isActive = subscriberDetails?.status === 'ACTIVE'
    return { isActive, subscriberDetails, raw: data }
  }

  /**
   * Initie un paiement : le client paie le marchand.
   * Moov envoie une notification USSD sur le téléphone du client
   * pour qu'il confirme avec son code PIN.
   *
   * @param {Object} params
   * @param {string} params.telephone   - Numéro Moov du client (sans indicatif, ex: 95100553)
   * @param {number} params.amount      - Montant en FCFA
   * @param {string} params.reference   - Référence unique de la transaction (notre id_transaction)
   *                                      -> envoyée comme "request-id" (sert d'index pour
   *                                      retrouver la transaction ensuite).
   * @param {string} params.message     - Description affichée au client (sert aussi de "remarks",
   *                                      champ obligatoire côté Moov).
   * @returns {Promise<{status: string, transactionId: string, raw: Object}>}
   */
  async customerPayMerchant({ telephone, amount, reference, message }) {
    if (!this._isConfigured) {
      console.log(`💳 [SIMULATION Moov Money] ${telephone} → ${amount} FCFA (ref: ${reference})`)
      return { status: 'PENDING', transactionId: reference, simulated: true }
    }

    const remarks = (message || 'Abonnement MaliKalan').substring(0, 60)

    const res = await fetch(`${this.baseUrl}/apiaccess/CustomerPayOnlineMerchant`, {
      method: 'POST',
      headers: this._headers('mror-transaction-ussd'),
      body: JSON.stringify({
        'request-id':    reference,
        'destination':   telephone,
        'amount':        String(amount),
        'remarks':       remarks,
        'message':       remarks,
        'extended-data': {},
      }),
    })

    const data = await res.json().catch(() => ({}))

    if (!res.ok) {
      throw new Error(`Moov CustomerPay — échec (${res.status}): ${JSON.stringify(data)}`)
    }

    console.log(`💳 Moov Money — demande envoyée vers ${telephone} (ref: ${reference}), statut brut: ${data?.status}, message: ${data?.message}`)

    return {
      status:        this._normalizeStatus(data?.status),
      transactionId: data?.['trans-id'] || reference,
      raw:           data,
    }
  }

  /**
   * Vérifie le statut d'une transaction par son identifiant externe (notre id_transaction).
   * À appeler en polling après initiation du paiement.
   *
   * @param {string} externalId - Notre id_transaction (le même "request-id" que celui
   *                               passé à customerPayMerchant — c'est ce qui permet à
   *                               Moov de retrouver la transaction).
   * @returns {Promise<{status: string, raw: Object}>} status: 'SUCCESS' | 'FAILED' | 'PENDING'
   */
  async getTransactionStatus(externalId) {
    if (!this._isConfigured) {
      return { status: 'SUCCESS', simulated: true }
    }

    const res = await fetch(`${this.baseUrl}/apiaccess/SearchTransactionByExtID`, {
      method: 'POST',
      headers: this._headers('process-check-transaction'),
      body: JSON.stringify({
        'request-id': externalId,
      }),
    })

    const data = await res.json().catch(() => ({}))

    if (!res.ok) {
      throw new Error(`Moov SearchTransaction — échec (${res.status}): ${JSON.stringify(data)}`)
    }

    return { status: this._normalizeStatus(data?.status), raw: data }
  }

  /**
   * Remboursement : le marchand transfère de l'argent vers le client.
   *
   * @param {Object} params
   * @param {string} params.telephone - Numéro Moov du client
   * @param {number} params.amount    - Montant à rembourser en FCFA
   * @param {string} params.reference - Référence unique
   */
  async merchantRefundCustomer({ telephone, amount, reference }) {
    const res = await fetch(
      `${this.baseUrl}/apiaccess/OnlineMerchantTransferMoneytoCustomer`,
      {
        method: 'POST',
        headers: this._headers('transfer-api-transaction'),
        body: JSON.stringify({
          'request-id':    reference,
          'destination':   telephone,
          'amount':        String(amount),
          'remarks':       'Remboursement Mali Kalan',
          'extended-data': {},
        }),
      }
    )

    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(`Moov Refund — échec (${res.status}): ${JSON.stringify(data)}`)
    }
    return { success: this._normalizeStatus(data?.status) === 'SUCCESS', raw: data }
  }
}

module.exports = new MoovMoneyService()