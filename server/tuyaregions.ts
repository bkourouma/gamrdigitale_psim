/** Centres de donnees du cloud Tuya (le projet Tuya en choisit un a sa creation ; l'Afrique releve de « eu »). */
export const TUYA_REGIONS: Record<string, string> = {
  eu: 'https://openapi.tuyaeu.com', // Europe centrale (Afrique comprise)
  'eu-w': 'https://openapi-weaz.tuyaeu.com', // Europe de l'Ouest
  us: 'https://openapi.tuyaus.com', // Amerique de l'Ouest
  'us-e': 'https://openapi-ueaz.tuyaus.com', // Amerique de l'Est
  in: 'https://openapi.tuyain.com', // Inde
  sg: 'https://openapi-sg.iotbing.com', // Singapour
  cn: 'https://openapi.tuyacn.com', // Chine
};

/** Libelles pour l'interface. */
export const TUYA_REGION_LABELS: Record<string, string> = {
  eu: 'Europe centrale (Afrique comprise)',
  'eu-w': "Europe de l'Ouest",
  us: "Amérique de l'Ouest",
  'us-e': "Amérique de l'Est",
  in: 'Inde',
  sg: 'Singapour',
  cn: 'Chine',
};
