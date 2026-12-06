#include <algorithm>
#include <iostream>
#include <vector>

int main() {
    std::vector<int> weights{2400, 1100, 800};
    std::sort(weights.begin(), weights.end());
    std::cout << "Dispatch manifest" << '\n';
    for (int grams : weights) std::cout << grams << " g" << '\n';
    std::cout << "3 parcels ready" << std::endl;
    return 0;
}
