const bcrypt = require('bcryptjs')
const crypto = require('crypto')
const pool = require('../src/config/db')

async function main() {
  const enabled = process.env.REVIEW_ACCOUNT_ENABLED === 'true'
  const telephone = process.env.REVIEW_CLIENT_PHONE && process.env.REVIEW_CLIENT_PHONE.trim()
  const name = process.env.REVIEW_CLIENT_NAME && process.env.REVIEW_CLIENT_NAME.trim()
  const otp = process.env.REVIEW_CLIENT_OTP
  if (!enabled || !telephone || !name || !/^\d{4}$/.test(otp || '')) {
    throw new Error('Configurez REVIEW_ACCOUNT_ENABLED=true, REVIEW_CLIENT_PHONE, REVIEW_CLIENT_NAME et REVIEW_CLIENT_OTP (4 chiffres).')
  }

  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query('ALTER TABLE client ADD COLUMN IF NOT EXISTS is_review_account BOOLEAN NOT NULL DEFAULT FALSE')
    const found = await db.query(
      'SELECT u.id, c.id_client, c.nom_complet, c.is_review_account, a.id_admin FROM utilisateur u LEFT JOIN client c ON c.id_client = u.id LEFT JOIN admin a ON a.id_admin = u.id WHERE u.telephone = $1 FOR UPDATE OF u',
      [telephone]
    )
    let clientId
    if (found.rows[0]) {
      const row = found.rows[0]
      if (row.id_admin || !row.id_client || !row.is_review_account || row.nom_complet !== name) {
        throw new Error('Ce numéro existe déjà et n’est pas marqué comme compte de revue. Choisissez un numéro libre dédié au test.')
      }
      clientId = row.id_client
    } else {
      const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12)
      const user = await db.query(
        'INSERT INTO utilisateur (telephone, mot_de_passe, est_actif) VALUES ($1, $2, TRUE) RETURNING id',
        [telephone, passwordHash]
      )
      clientId = user.rows[0].id
      await db.query(
        'INSERT INTO client (id_client, nom_complet, code_otp, is_review_account) VALUES ($1, $2, $3, TRUE)',
        [clientId, name, otp]
      )
    }

    await db.query('ALTER TABLE paiement ADD COLUMN IF NOT EXISTS id_client INT REFERENCES client(id_client) ON DELETE CASCADE')
    const transactionId = 'review-' + crypto.createHash('sha256').update(telephone).digest('hex').slice(0, 32)
    await db.query(
      "INSERT INTO paiement (id_transaction, montant, statut, id_client) VALUES ($1, 0, 'Test', $2) ON CONFLICT (id_transaction) DO NOTHING",
      [transactionId, clientId]
    )
    await db.query(
      "INSERT INTO abonnement (id_client, id_transaction, date_debut, date_fin, statut, montant) VALUES ($1, $2, CURRENT_DATE, DATE '9999-12-31', 'Actif', 0) ON CONFLICT (id_transaction) DO NOTHING",
      [clientId, transactionId]
    )
    await db.query('COMMIT')
    console.log('Compte de revue prêt. Aucun SMS ni paiement réel effectué.')
  } catch (err) {
    await db.query('ROLLBACK')
    throw err
  } finally {
    db.release()
    await pool.end()
  }
}

main().catch((err) => {
  console.error('Échec de la préparation du compte de revue :', err.message)
  process.exitCode = 1
})
