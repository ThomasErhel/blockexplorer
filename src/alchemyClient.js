async function request(method, params = []) {
  const response = await fetch("/api/alchemy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "Alchemy request failed");
  }
  return payload;
}

const alchemy = {
  core: {
    getBlockNumber: () => request("getBlockNumber"),
    getBlockWithTransactions: (blockHashOrBlockTag) =>
      request("getBlockWithTransactions", [blockHashOrBlockTag]),
    getTransactionReceipt: (transactionHash) =>
      request("getTransactionReceipt", [transactionHash]),
    getBalance: (address) => request("getBalance", [address]),
    getTokenMetadata: (address, tokenId) =>
      request("getTokenMetadata", [address, tokenId]),
    getAssetTransfers: (params) => request("getAssetTransfers", [params]),
    waitForTransaction: (transactionHash) =>
      request("waitForTransaction", [transactionHash]),
  },
  nft: {
    getFloorPrice: (contractAddress) =>
      request("getFloorPrice", [contractAddress]),
  },
};

export default alchemy;
