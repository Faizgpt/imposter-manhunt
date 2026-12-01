process.env.EXPO_PUBLIC_USE_RN_FETCH = "1";

module.exports = {
  preset: "jest-expo",
  testMatch: ["<rootDir>/tests/**/*.ui.test.tsx"],
  moduleNameMapper: {
    "^react$": "<rootDir>/node_modules/react",
    "^expo/src/winter$": "<rootDir>/tests/mocks/expo-winter.cjs",
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
};
