# Chapitre 4 — Implémentation

## 4.1 Environnement de développement

### 4.1.1 Architecture globale de la pile technologique

L'implémentation du système de gouvernance DAO repose sur une architecture en trois couches distinctes et complémentaires : une couche blockchain locale, une couche applicative backend et une couche d'interface utilisateur frontend. Cette séparation des responsabilités facilite la maintenance du système et permet de tester chaque composant de manière indépendante.

La **Figure 4.1** illustre la disposition de cette architecture :

```
┌─────────────────────────────────────────────────────────────┐
│                    Navigateur (React + Vite)                 │
│   Dashboard │ Membership │ Propose │ Vote │ Results          │
│                    ↕  ethers.js / MetaMask                   │
└────────────────────────┬────────────────────────────────────┘
                         │ JSON-RPC (port 8545)
                         │ REST API (port 5000)
┌────────────┐    ┌──────┴───────┐    ┌────────────────────┐
│  Hardhat   │    │ Node.js /    │    │   IPFS (simulé)    │
│  Localhost │    │ Express.js   │    │   in-memory Map    │
│  (chain)   │◄───┤  Écoute      │    │   POST /ipfs/upload│
│  port 8545 │    │  événements  │    │   GET /ipfs/gateway│
└────────────┘    └─────────────┘    └────────────────────┘
```

### 4.1.2 Outils et frameworks utilisés

**Hardhat** constitue le cœur de l'environnement blockchain local. Il est configuré (fichier [`hardhat.config.js`](file:///c:/Users/AURES/Desktop/test/DAOs/hardhat.config.js)) pour compiler les contrats en Solidity `0.8.20` avec le compilateur optimisé (`optimizer: true, runs: 200`), et expose un nœud JSON-RPC local sur `http://127.0.0.1:8545` (Chain ID `0x7A69` / 31337). Cette configuration permet de miner des blocs à la demande via les méthodes `hardhat_mine` et `evm_increaseTime`, ce qui est indispensable pour simuler le cycle de vie complet d'une proposition de gouvernance sans attendre des délais réels.

**Node.js** associé au framework **Express.js** (version 4.x) compose le backend applicatif, lancé sur le port `5000`. Le serveur est démarré via la commande `node server.js` depuis le répertoire `backend/`. Il assume trois responsabilités distinctes : servir de passerelle REST pour le frontend, capturer et journaliser les événements émis par les contrats intelligents, et simuler un nœud IPFS pour le stockage des métadonnées des propositions. La bibliothèque **ethers.js v6** est utilisée pour interagir avec la blockchain, aussi bien côté serveur (lecture d'événements, appels de vue) que côté client (signature des transactions via MetaMask).

**React** (version 18, couplé à **Vite** comme bundler) constitue la couche de présentation. Le projet frontend est lancé via `npm run dev` depuis le répertoire `frontend/`, et est accessible par défaut sur le port `5173`. La navigation entre les pages est assurée par **React Router v6** (`BrowserRouter`).

**IPFS** est simulé dans ce projet par un stockage en mémoire côté backend (une `Map` JavaScript). Lors de la soumission d'une proposition, les métadonnées (description, template, calldata encodée, adresse du proposeur, horodatage) sont sérialisées en JSON, hachées via SHA-256, puis un CID synthétique préfixé par `Qm` est généré et retourné au client. Ce CID est ensuite utilisé comme description de la proposition sur la chaîne, créant ainsi un lien immuable entre l'identifiant on-chain et les métadonnées off-chain.

### 4.1.3 Intégration avec MetaMask

L'intégration de **MetaMask** est gérée directement dans le composant racine [`App.jsx`](file:///c:/Users/AURES/Desktop/test/DAOs/frontend/src/App.jsx). Lors du chargement de l'application, un effet React (`useEffect`) vérifie la présence de `window.ethereum` et, dans les environnements multi-portefeuilles, sélectionne prioritairement le fournisseur MetaMask via `ethereum.providers.find(p => p.isMetaMask)`. L'application écoute ensuite les événements `accountsChanged` (changement de compte) et `chainChanged` (changement de réseau) pour maintenir la cohérence de l'état de connexion.

Lors de la connexion, la fonction `switchNetwork()` est invoquée de manière asynchrone : elle tente de basculer MetaMask vers le réseau Hardhat Localhost (Chain ID `0x7a69`). Si le réseau n'est pas encore enregistré dans MetaMask, la méthode `wallet_addEthereumChain` est appelée pour l'ajouter automatiquement avec les paramètres `rpcUrls: ['http://127.0.0.1:8545']`. Toutes les transactions (proposition, commit de vote, révélation, exécution) sont signées localement par MetaMask et diffusées au nœud Hardhat, garantissant que la clé privée de l'utilisateur ne quitte jamais le navigateur.

---

## 4.2 Contrats intelligents

La suite de contrats déployés comprend six fichiers Solidity, compilés et déployés séquentiellement par le script [`scripts/deploy.js`](file:///c:/Users/AURES/Desktop/test/DAOs/scripts/deploy.js).

### 4.2.1 Token de gouvernance — `GOVToken` (ERC-20)

Le contrat [`GOVToken.sol`](file:///c:/Users/AURES/Desktop/test/DAOs/contracts/GOVToken.sol) implémente le jeton ERC-20 de gouvernance (symbole : `GOV`) en héritant des extensions OpenZeppelin v5 : `ERC20`, `ERC20Permit` (signatures sans gas, EIP-2612) et `ERC20Votes` (mécanisme de délégation et de points de contrôle — *checkpoints* — pour le calcul des pouvoirs de vote).

À la construction, une offre initiale de **1 000 000 GOV** est frappée et attribuée au déployeur. Pour les besoins du mode démo, une fonction publique `faucetMint(uint256 amount)` est exposée, permettant à n'importe quelle adresse de frapper jusqu'à **1 000 GOV par appel**, sans restriction sur le nombre d'appels. Ce choix délibéré vise à simplifier l'onboarding des participants dans un contexte de démonstration, au détriment d'un contrôle strict de l'offre.

Les trois surcharges obligatoires (`_afterTokenTransfer`, `_mint`, `_burn`) sont implémentées pour résoudre le conflit d'héritage entre `ERC20` et `ERC20Votes`.

### 4.2.2 Contrôleur temporel — `DAOTimelock`

Le contrat [`DAOTimelock.sol`](file:///c:/Users/AURES/Desktop/test/DAOs/contracts/DAOTimelock.sol) est une extension minimaliste d'`OpenZeppelin/TimelockController`. Il est déployé avec un délai minimal de **1 seconde** (à comparer aux 24–72 heures recommandés en production), ce qui permet une exécution quasi-immédiate des propositions approuvées dans l'environnement de développement. Les rôles `PROPOSER_ROLE` et `EXECUTOR_ROLE` sont ensuite configurés par le script de déploiement : seul le contrat Governor peut soumettre des opérations, et n'importe quelle adresse (adresse zéro) peut déclencher l'exécution.

### 4.2.3 Contrat de gouvernance — `DAOGovernor`

Le contrat central [`DAOGovernor.sol`](file:///c:/Users/AURES/Desktop/test/DAOs/contracts/DAOGovernor.sol) constitue le cœur du système. Il hérite de six modules OpenZeppelin : `Governor`, `GovernorSettings`, `GovernorCountingSimple`, `GovernorVotes`, `GovernorVotesQuorumFraction` et `GovernorTimelockControl`.

#### Paramètres de gouvernance

| Paramètre              | Valeur       | Signification                                  |
|------------------------|--------------|------------------------------------------------|
| `votingDelay`          | 1 bloc       | Délai entre la création et l'ouverture du vote |
| `votingPeriod`         | 50 blocs     | Durée de la période de vote                    |
| `proposalThreshold`    | 0 GOV        | Seuil minimal pour proposer (désactivé)        |
| Quorum (`QuorumFraction`) | 0%        | Aucun quorum requis (mode démo)                |

#### Vote quadratique

Le calcul du pouvoir de vote est implémenté en surchargeant la fonction `_getVotes()`. Contrairement à l'implémentation standard qui lit les checkpoints de délégation, la version implémentée lit directement le solde courant du votant via `IERC20(address(token)).balanceOf(account)`, puis applique la formule du vote quadratique :

$$w = \sqrt{b \times 10^{18}}$$

où $b$ représente le solde en wei. Ainsi, un détenteur de **1 GOV** obtient un poids de **1** (unité normalisée), et un détenteur de **4 GOV** n'obtient qu'un poids de **2**, ce qui atténue la concentration du pouvoir de vote au bénéfice d'une distribution plus équitable entre les participants.

#### Mécanisme Commit–Reveal

Pour garantir la confidentialité des votes durant la phase active, le contrat implémente un mécanisme *commit-reveal* en deux phases :

1. **Phase de commit** — `commitVote(uint256 proposalId, bytes32 commitment)` : Le votant soumet l'empreinte cryptographique de son choix, calculée comme :

   ```solidity
   keccak256(abi.encodePacked(msg.sender, proposalId, support, secret))
   ```

   L'engagement est stocké dans le mapping `commitments[proposalId][voter]`. Un double commit est rejeté et journalisé via l'événement `VoteRejected`.

2. **Phase de reveal** — `revealVote(uint256 proposalId, uint8 support, string memory secret)` : Le votant révèle son choix et son secret. Le contrat recalcule l'empreinte et la compare à l'engagement stocké. Si la vérification réussit, `_castVote()` est appelé internement, déclenchant l'événement `VoteCast` standard (compatible OpenZeppelin) et l'événement custom `VoteRevealed` incluant le poids quadratique calculé.

#### Règles de succès et de défaite

La condition de succès est redéfinie par la surcharge de `_voteSucceeded()` : la proposition est approuvée si et seulement si `forVotes > againstVotes` (majorité stricte). Une égalité est traitée comme une défaite. La fonction `state()` est également surchargée pour appliquer ce contrôle *belt-and-suspenders* : si l'état retourné par la chaîne est `Succeeded`, mais que la majorité stricte ou le quorum ne sont pas atteints, l'état est reclassifié en `Defeated`. Enfin, `_execute()` comporte une garde qui empêche l'exécution d'une proposition dans l'état `Defeated`.

### 4.2.4 Contrat de trésorerie — `Treasury`

Le contrat `Treasury.sol` est un portefeuille simple contrôlé exclusivement par le `DAOTimelock`. Il expose une fonction `withdrawETH(address payable to, uint256 amount)` qui ne peut être appelée que par l'adresse du Timelock. Lors du déploiement, il est approvisionné avec **10 ETH** depuis le compte du déployeur, servant de réserve pour les propositions de type *Treasury Transfer*.

---

## 4.3 Interface utilisateur (Frontend)

### 4.3.1 Architecture et navigation

L'interface frontend est construite avec **React 18** et **React Router v6**. L'application est structurée autour d'un composant racine `App.jsx` qui gère l'état de connexion du portefeuille et distribue les props `provider` et `address` aux composants enfants. La navigation principale expose cinq routes :

| Route          | Composant         | Rôle                                          |
|----------------|-------------------|-----------------------------------------------|
| `/`            | `Dashboard`       | Page d'accueil et guide des étapes            |
| `/delegate`    | `Delegate`        | Adhésion, mint de GOV et délégation           |
| `/propose`     | `CreateProposal`  | Création de propositions avec templates        |
| `/cast-vote`   | `CastVote`        | Commit, révélation et avancement des blocs    |
| `/results`     | `Results`         | Résultats, file d'attente et exécution        |

La barre de navigation (`<nav className="navbar">`) est persistante et affiche dynamiquement le lien actif grâce à `useLocation()`. Le composant `WalletConnect` gère l'affichage du bouton de connexion/déconnexion et l'adresse tronquée du compte connecté.

### 4.3.2 Page Membership (`Delegate.jsx`)

Cette page sert de point d'entrée pour les nouveaux membres. Elle affiche le solde GOV courant de l'utilisateur, récupéré à la fois depuis le backend REST (`GET /membership/:address`) et directement depuis le contrat via `ethers.Contract`. Elle expose le bouton **Mint GOV** qui appelle `faucetMint(1000 * 10^18)` sur le contrat `GOVToken`, signé par MetaMask. La page affiche également l'historique des événements `FaucetMint` reçus du backend en temps réel.

### 4.3.3 Page Propose (`CreateProposal.jsx`)

Cette page permet de soumettre une proposition on-chain en suivant un flux en deux étapes :

1. **Sélection du template** : L'utilisateur choisit parmi quatre templates prédéfinis dans un menu déroulant :
   - **Signaling** (texte uniquement, calldata `0x`, cible adresse zéro)
   - **Treasury Transfer** (génère `withdrawETH(recipient, amount)` encodé via `ethers.Interface`)
   - **Update DAO Parameter** (génère `setVotingDelay` ou `setVotingPeriod`)
   - **Buy NFT** (demo, génère `buyNFT(tokenId)` avec envoi d'ETH)

2. **Upload IPFS et soumission** : Les métadonnées (description, template, calldata, adresse du proposeur, timestamp) sont uploadées via `POST /ipfs/upload`. Le CID retourné est utilisé comme paramètre `description` dans l'appel `governor.propose([target], [value], [calldata], cid)`. La transaction est signée par MetaMask, et après confirmation, le `proposalId` est extrait depuis les logs de la transaction (`ProposalCreated`) pour rediriger l'utilisateur vers la page de vote.

### 4.3.4 Page Vote (`CastVote.jsx`)

Cette page gère la séquence complète d'interaction avec le mécanisme Commit–Reveal :

- **Commit** : L'utilisateur sélectionne son choix (Pour / Contre / Abstention), saisit un secret, et l'application calcule localement `keccak256(abi.encodePacked(voter, proposalId, support, secret))` avant d'appeler `commitVote()`.
- **Avancement des blocs** : Un bouton **Advance to Voting** envoie une requête `POST /rpc/mine` au backend, qui pilote `hardhat_mine` via JSON-RPC pour avancer le nombre de blocs nécessaire à la transition d'état de la proposition.
- **Reveal** : Une fois la phase de commit terminée, l'utilisateur révèle son vote via `revealVote(proposalId, support, secret)`, ce qui déclenche le comptage effectif du vote on-chain.

### 4.3.5 Page Results (`Results.jsx`)

Cette page présente l'état détaillé de chaque proposition : compteurs de votes (Pour, Contre, Abstention), poids quadratique correspondant, état de la proposition (`Active`, `Succeeded`, `Defeated`, `Queued`, `Executed`) et les actions disponibles selon cet état. Les boutons **Queue** et **Execute** permettent de finaliser le cycle de vie de la proposition en appelant respectivement `governor.queue()` et `governor.execute()` sur le contrat, avec les paramètres de description et de calldata originaux.

---

## 4.4 Backend — Journalisation et Événements

### 4.4.1 Architecture du serveur

Le serveur Express ([`backend/server.js`](file:///c:/Users/AURES/Desktop/test/DAOs/backend/server.js)) est structuré en deux parties fonctionnelles : les routes REST exposées au frontend, et un processus de surveillance des événements on-chain actif en arrière-plan.

Au démarrage, les adresses des contrats déployés sont lues depuis `backend/config/deployedAddresses.json`, un fichier JSON automatiquement généré et mis à jour par le script `deploy.js` à chaque redéploiement. Cette approche évite la duplication manuelle des adresses entre les différents composants du système.

### 4.4.2 Capture des événements on-chain

Une instance `ethers.JsonRpcProvider` est créée au démarrage du serveur pour écouter les événements émis par le contrat `DAOGovernor` et le contrat `GOVToken`. Les événements surveillés sont les suivants :

| Événement         | Contrat     | Données journalisées                                          |
|-------------------|-------------|---------------------------------------------------------------|
| `Transfer` (mint) | GOVToken    | Adresse destinataire, montant GOV frappé                     |
| `ProposalCreated` | DAOGovernor | ID de proposition, adresse du proposeur, CID IPFS             |
| `VoteCommitted`   | DAOGovernor | ID de proposition, votant, empreinte cryptographique          |
| `VoteRevealed`    | DAOGovernor | ID de proposition, votant, choix, poids quadratique           |
| `VoteRejected`    | DAOGovernor | ID de proposition, votant, raison du rejet                    |
| `ProposalQueued`  | DAOGovernor | ID de proposition                                             |
| `ProposalExecuted`| DAOGovernor | ID de proposition, confirmation d'exécution                   |

Pour chaque type d'événement, un gestionnaire dédié est enregistré via `governorContract.on(eventName, handler)`. Un mécanisme de **déduplication** basé sur la paire `(transactionHash, logIndex)` est implémenté via un `Set` JavaScript pour éviter les journaux en double liés aux reconnexions du fournisseur ou aux rebroadcasts du réseau Hardhat.

Au démarrage, le serveur exécute également une requête d'historique (`queryFilter` depuis le bloc 0) pour rejouer tous les événements passés et reconstituer l'historique complet, même après un redémarrage du backend.

### 4.4.3 Simulation IPFS

L'endpoint `POST /ipfs/upload` reçoit un objet JSON du frontend, le sérialise, calcule une empreinte SHA-256, et génère un CID synthétique au format `Qm` + 44 caractères hexadécimaux. La paire `(CID, données)` est stockée dans une `Map` JavaScript en mémoire. L'endpoint `GET /ipfs/gateway/:cid` permet de récupérer les métadonnées associées à un CID. Cette simulation remplace un nœud IPFS réel sans modifier le flux applicatif du frontend.

> **Limitation** : Les données stockées en mémoire sont perdues à chaque redémarrage du serveur. Un déploiement en production devrait utiliser un nœud IPFS réel (via l'API Kubo ou un service tel que Pinata) ou une base de données persistante.

### 4.4.4 Gestion du temps et des blocs

L'endpoint `POST /rpc/mine` expose une interface REST pour contrôler la progression de la blockchain locale. Il accepte deux paramètres optionnels :

- `seconds` : augmente le timestamp de la chaîne via `evm_increaseTime`, puis mine un bloc.
- `blocks` : mine un nombre arbitraire de blocs via `hardhat_mine` (encodé en hexadécimal).

Après l'avancement des blocs, si un `proposalId` est fourni, le serveur interroge l'état de la proposition et journalise `ProposalSucceeded` ou `ProposalDefeated` selon le résultat. Ce mécanisme permet au frontend de déclencher les transitions d'état du cycle de gouvernance (Pending → Active → Succeeded/Defeated) sans intervention manuelle sur la ligne de commande.

---

## 4.5 Limitations et choix du mode démo

Le présent prototype est conçu pour illustrer les mécanismes fondamentaux d'une DAO de gouvernance dans un contexte académique et de démonstration. Plusieurs simplifications ont été délibérément introduites par rapport à un déploiement en production.

### 4.5.1 Quorum désactivé

La fraction de quorum est fixée à **0%** dans le constructeur du `DAOGovernor` (`GovernorVotesQuorumFraction(0)`). Dans un système de gouvernance réel, un quorum minimum (typiquement 4% à 10% de l'offre totale) est indispensable pour garantir la légitimité des décisions et prévenir les attaques de gouvernance par faible participation. L'absence de quorum a été choisie ici pour permettre de valider des scénarios de vote avec un nombre restreint de comptes de test.

### 4.5.2 Minting non restreint

La fonction `faucetMint()` du contrat `GOVToken` autorise jusqu'à **1 000 GOV par appel**, sans restriction temporelle ni par portefeuille. Cette conception simplifie la distribution des jetons de test mais serait incompatible avec un déploiement sur un réseau public, où un mécanisme de faucet contrôlé (cooldown, vérification d'identité) serait nécessaire.

### 4.5.3 Avancement manuel des blocs

Le passage de l'état `Pending` à `Active`, puis à `Succeeded` ou `Defeated`, nécessite l'avancement manuel des blocs via le bouton **Advance to Voting** (ou l'endpoint `/rpc/mine`). En production sur un réseau public (Ethereum mainnet, Arbitrum, etc.), ces transitions se produisent naturellement au fil du temps, et le `votingDelay` (1 bloc) et `votingPeriod` (50 blocs) seraient exprimés en blocs réels avec leurs durées correspondantes (environ 12 secondes par bloc sur Ethereum).

### 4.5.4 Stockage IPFS en mémoire

Le stockage des métadonnées des propositions repose sur une `Map` JavaScript en mémoire côté serveur, qui simule un nœud IPFS. Cette approche est volatile : les métadonnées sont perdues à chaque redémarrage du backend. Une version de production devrait utiliser un véritable nœud IPFS distribué, couplé à un service d'épinglage (*pinning service*) pour garantir la disponibilité permanente des données.

### 4.5.5 Absence de sécurité réseau

Le backend ne dispose d'aucune authentification, ni de rate limiting, ni de validation stricte des entrées côté serveur (hormis celles imposées par les contrats on-chain). L'accès CORS est ouvert (`app.use(cors())`). Ces configurations, acceptables pour un environnement de développement local, seraient inacceptables en production.

### 4.5.6 Templates réduits

L'interface de proposition expose quatre templates. En production, un système de gouvernance DAO devrait prendre en charge un ensemble plus large d'actions on-chain : mise à jour de paramètres complexes, appels multi-cibles (*batch proposals*), intégration avec des protocoles DeFi externes, gestion de contrats de proxy upgradeable, etc. Les templates *Signaling* et *Treasury Transfer* ont été priorisés car ils couvrent les deux cas d'usage les plus représentatifs pour la démonstration.

### 4.5.7 Améliorations futures envisagées

| Axe d'amélioration             | Description                                                                                         |
|--------------------------------|-----------------------------------------------------------------------------------------------------|
| **Réseau de test public**      | Déploiement sur Sepolia ou Holesky pour une validation avec de vraies latences et transactions      |
| **Quorum configurable**        | Paramétrage dynamique du quorum via une proposition de gouvernance elle-même                        |
| **IPFS réel**                  | Intégration de l'API Kubo ou du service Pinata pour la persistance décentralisée des métadonnées   |
| **MACI / ZK-voting**          | Remplacement du Commit–Reveal par un schéma à preuve à divulgation nulle (ZKP) pour garantir l'anonymat complet |
| **Notifications en temps réel**| Utilisation de WebSockets ou Server-Sent Events pour pousser les événements on-chain au frontend sans polling |
| **Tests d'intégration E2E**    | Extension de la suite de tests Hardhat existante avec des scénarios d'attaque (spam de propositions, manipulation du vote) |
| **Contrat de gouvernance multi-sig** | Ajout d'une couche de sécurité avec un contrat Gnosis Safe pour les opérations administratives critiques |
