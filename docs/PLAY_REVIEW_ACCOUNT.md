# Compte apprenant de revue Google Play

Ce compte est dédié à l'équipe de revue. Il utilise un OTP stable sans SMS et un abonnement de test à montant nul jusqu'au 31 décembre 9999. N'utilisez pas le numéro ou les données d'un vrai client.

## Variables Railway

Dans le service backend, configurez :

- REVIEW_ACCOUNT_ENABLED=true
- REVIEW_CLIENT_PHONE=+223XXXXXXXX (numéro dédié au test, au format attendu par l'application)
- REVIEW_CLIENT_NAME=Compte de revue Mali Kalan
- REVIEW_CLIENT_OTP=1234 (remplacez par votre code fixe à 4 chiffres ; communiquez-le uniquement aux réviseurs Google Play)

N'activez pas cette option sans un numéro dédié. Les autres comptes continuent à recevoir leurs OTP par SMS.

## Initialiser le compte

Après le déploiement du backend et la configuration de ces variables, exécutez une fois depuis le dépôt lié au projet Railway :

    railway run npm run review:setup

Le script crée le compte client s'il n'existe pas, puis ajoute une transaction de test à 0 FCFA et un abonnement actif permanent. Il refuse d'utiliser un numéro déjà attribué à un compte différent.

## Informations à fournir dans Play Console

Dans Contenu de l'application > Informations de connexion, indiquez que certaines fonctions nécessitent une connexion. Fournissez le numéro dédié, le code OTP fixe et ces instructions en anglais :

    Open Mali Kalan. Enter the review phone number and request the code.
    Enter the static review code provided in these instructions.
    This account has an active test subscription and can access courses and lessons without making a payment.

Gardez ces informations valides. Ne communiquez pas le mot de passe administrateur. Le compte réservé à la revue ne peut pas être supprimé par la route de suppression.

## Suppression d'un compte client

Après authentification, l'application mobile peut appeler DELETE /api/auth/account avec l'en-tête Authorization: Bearer <token>. La route ne supprime que le client connecté, jamais un autre utilisateur ni un compte administrateur. Elle supprime également ses paiements liés à la colonne paiement.id_client ; les abonnements et détails Orange Money/Moov associés sont supprimés en cascade.

L'application mobile doit afficher une action de suppression, demander confirmation à l'utilisateur, puis appeler cette route et fermer la session locale.
